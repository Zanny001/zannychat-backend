const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { conversationsLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');

const router = express.Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXTENSIONS = new Set(['jpg', 'png', 'webp', 'gif', 'heic', 'heif', 'mp4', 'mov']);
const MIME_BY_EXTENSION = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime',
};

router.use(requireAuth, conversationsLimiter);

function enabled(res) {
  if (!supabaseAdmin) {
    res.status(500).json({ error: 'Backend is not configured' });
    return false;
  }
  if (String(process.env.STATUS_ARCHIVE_ENABLED || '').trim().toLowerCase() !== 'true') {
    res.status(503).json({ error: 'Status archive is not enabled yet' });
    return false;
  }
  return true;
}

function isSafeOwnerStatusPath(path, ownerId, statusId) {
  if (typeof path !== 'string') return false;
  const prefix = `${ownerId}/${statusId}/`;
  if (!path.startsWith(prefix)) return false;
  const filename = path.slice(prefix.length);
  const parts = filename.split('.');
  if (parts.length !== 2 || !['photo', 'video'].includes(parts[0])) return false;
  const extension = parts[1].toLowerCase();
  if (!EXTENSIONS.has(extension)) return false;
  return (parts[0] === 'photo' && extension !== 'mp4' && extension !== 'mov')
    || (parts[0] === 'video' && (extension === 'mp4' || extension === 'mov'));
}

async function signArchivePath(mediaPath) {
  if (!mediaPath) return null;
  const { data, error } = await supabaseAdmin.storage.from('status-archive').createSignedUrl(mediaPath, 300);
  if (error) {
    console.warn('[status-archive] media signing failed:', error.message);
    return null;
  }
  return data?.signedUrl || null;
}

async function cleanArchiveSourcePath(ownerId, archiveId, sourcePath) {
  if (!sourcePath) return true;
  const { error } = await supabaseAdmin.storage.from('status-media').remove([sourcePath]);
  if (error) {
    console.warn('[status-archive] source media cleanup pending:', error.message);
    return false;
  }
  const { error: markError } = await supabaseAdmin.rpc('mark_status_archive_source_cleaned', {
    p_owner_id: ownerId,
    p_archive_id: archiveId,
  });
  if (markError) console.warn('[status-archive] source cleanup marker failed:', markError.message);
  return !markError;
}

router.post('/expired', async (req, res) => {
  if (!enabled(res)) return;
  const ownerId = req.user.id;
  let archived = 0;
  let failed = 0;
  let more = false;

  for (let batch = 0; batch < 10; batch += 1) {
    const { data: expired, error } = await supabaseAdmin.rpc('list_expired_statuses_for_archive', {
      p_owner_id: ownerId,
      p_limit: 100,
    });
    if (error) {
      console.error('[status-archive] expired status lookup failed:', error.message);
      return res.status(500).json({ error: 'Unable to load expired statuses for archiving', archived, failed: failed + 1 });
    }
    if (!expired?.length) break;

    let batchFailed = 0;
    for (const status of expired) {
      let archiveMediaPath = null;
      let mediaUnavailable = false;
      if (status.media_path) {
        if (!isSafeOwnerStatusPath(status.media_path, ownerId, status.status_id)) {
          failed += 1;
          batchFailed += 1;
          continue;
        }
        const extension = status.media_path.split('.').pop().toLowerCase();
        const filename = status.media_path.split('/').pop();
        const { data: blob, error: downloadError } = await supabaseAdmin.storage.from('status-media').download(status.media_path);
        if (downloadError || !blob) {
          console.warn('[status-archive] source media download failed:', downloadError?.message || 'empty file');
          failed += 1;
          batchFailed += 1;
          continue;
        }
        archiveMediaPath = `${ownerId}/${status.status_id}/${filename}`;
        const contentType = blob.type || MIME_BY_EXTENSION[extension];
        const { error: uploadError } = await supabaseAdmin.storage.from('status-archive')
          .upload(archiveMediaPath, blob, { contentType, upsert: true });
        if (uploadError) {
          console.warn('[status-archive] archive media upload failed:', uploadError.message);
          failed += 1;
          batchFailed += 1;
          continue;
        }
      } else if (status.media_kind) {
        mediaUnavailable = true;
      }

      const { data: archiveId, error: finalizeError } = await supabaseAdmin.rpc('finalize_status_archive', {
        p_owner_id: ownerId,
        p_status_id: status.status_id,
        p_archive_media_path: archiveMediaPath,
        p_media_unavailable: mediaUnavailable,
      });
      if (finalizeError || !archiveId) {
        if (archiveMediaPath) await supabaseAdmin.storage.from('status-archive').remove([archiveMediaPath]);
        console.error('[status-archive] archive finalization failed:', finalizeError?.message || 'missing archive ID');
        failed += 1;
        batchFailed += 1;
        continue;
      }

      if (status.media_path) await cleanArchiveSourcePath(ownerId, archiveId, status.media_path);
      archived += 1;
    }

    if (batchFailed > 0) break;
    if (expired.length < 100) break;
    if (batch === 9) more = true;
  }

  return res.json({ archived, failed: failed + (more ? 1 : 0), more });
});

router.get('/', async (req, res) => {
  if (!enabled(res)) return;
  const ownerId = req.user.id;
  const { data, error } = await supabaseAdmin.rpc('list_status_archives', { p_owner_id: ownerId });
  if (error) {
    console.error('[status-archive] list failed:', error.message);
    return res.status(500).json({ error: 'Unable to load Status archive' });
  }
  const archives = await Promise.all((data || []).map(async (row) => {
    if (row.source_media_path) await cleanArchiveSourcePath(ownerId, row.archive_id, row.source_media_path);
    return {
      archive_id: row.archive_id,
      source_status_id: row.source_status_id,
      status_text: row.status_text,
      media_kind: row.media_kind,
      media_unavailable: row.media_unavailable,
      original_created_at: row.original_created_at,
      original_expires_at: row.original_expires_at,
      archived_at: row.archived_at,
      retention_expires_at: row.retention_expires_at,
      media_url: await signArchivePath(row.media_path),
    };
  }));
  return res.json({ archives });
});

router.delete('/:archiveId', async (req, res) => {
  if (!enabled(res)) return;
  const { archiveId } = req.params;
  if (!UUID_RE.test(archiveId)) return res.status(400).json({ error: 'Invalid archive ID' });
  const ownerId = req.user.id;
  const { data, error } = await supabaseAdmin.rpc('get_status_archive_media_paths', {
    p_owner_id: ownerId,
    p_archive_id: archiveId,
  });
  if (error || !Array.isArray(data) || !data.length) return res.status(404).json({ error: 'Archive item not found' });
  const paths = [];
  if (data[0].media_path) paths.push(data[0].media_path);
  if (data[0].source_media_path) paths.push(data[0].source_media_path);
  if (data[0].source_media_path) {
    const { error: sourceError } = await supabaseAdmin.storage.from('status-media').remove([data[0].source_media_path]);
    if (sourceError) return res.status(500).json({ error: 'Source media cleanup is pending; item retained for retry' });
  }
  if (data[0].media_path) {
    const { error: archiveError } = await supabaseAdmin.storage.from('status-archive').remove([data[0].media_path]);
    if (archiveError) return res.status(500).json({ error: 'Archive media could not be removed; item retained for retry' });
  }
  const { data: deleted, error: deleteError } = await supabaseAdmin.rpc('delete_status_archive', {
    p_owner_id: ownerId,
    p_archive_id: archiveId,
  });
  if (deleteError || !deleted) return res.status(500).json({ error: 'Archive item could not be deleted' });
  return res.status(204).end();
});

router.post('/highlights', async (req, res) => {
  if (!enabled(res)) return;
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const archiveIds = Array.isArray(req.body?.archiveIds) ? req.body.archiveIds : [];
  if (!title || title.length > 32) return res.status(400).json({ error: 'Highlight titles must be 1–32 characters' });
  if (archiveIds.length < 1 || archiveIds.length > 20 || archiveIds.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) {
    return res.status(400).json({ error: 'Choose between 1 and 20 valid archive items' });
  }
  const { data, error } = await supabaseAdmin.rpc('create_status_highlight', {
    p_owner_id: req.user.id,
    p_title: title,
    p_archive_ids: archiveIds,
  });
  if (error) {
    const status = /unavailable|unique|20|title/i.test(error.message || '') ? 400 : 500;
    if (status === 500) console.error('[status-archive] highlight create failed:', error.message);
    return res.status(status).json({ error: status === 400 ? error.message : 'Unable to create Highlight' });
  }
  return res.status(201).json({ highlight_id: data });
});

router.get('/highlights', async (req, res) => {
  if (!enabled(res)) return;
  const ownerId = req.user.id;
  const { data, error } = await supabaseAdmin.rpc('list_status_highlights', { p_owner_id: ownerId });
  if (error) {
    console.error('[status-archive] highlight list failed:', error.message);
    return res.status(500).json({ error: 'Unable to load Highlights' });
  }
  const highlights = await Promise.all((data || []).map(async (highlight) => {
    const { data: items, error: itemError } = await supabaseAdmin.rpc('list_status_highlight_items', {
      p_owner_id: ownerId,
      p_highlight_id: highlight.highlight_id,
    });
    if (itemError) return { ...highlight, items: [] };
    const signedItems = await Promise.all((items || []).map(async (item) => ({
      archive_id: item.archive_id,
      status_text: item.status_text,
      media_kind: item.media_kind,
      media_unavailable: item.media_unavailable,
      original_created_at: item.original_created_at,
      position: item.position,
      media_url: await signArchivePath(item.media_path),
    })));
    return { ...highlight, items: signedItems };
  }));
  return res.json({ highlights });
});

router.delete('/highlights/:highlightId', async (req, res) => {
  if (!enabled(res)) return;
  const { highlightId } = req.params;
  if (!UUID_RE.test(highlightId)) return res.status(400).json({ error: 'Invalid Highlight ID' });
  const { data, error } = await supabaseAdmin.rpc('delete_status_highlight', {
    p_owner_id: req.user.id,
    p_highlight_id: highlightId,
  });
  if (error || !data) return res.status(404).json({ error: 'Highlight not found' });
  return res.status(204).end();
});

module.exports = router;
