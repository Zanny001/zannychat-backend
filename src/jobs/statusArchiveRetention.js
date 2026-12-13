async function runStatusArchiveRetentionCleanup({ admin, limit = 100 } = {}) {
  if (!admin) throw new Error('Supabase admin client is required');
  const { data: expired, error } = await admin.rpc('list_expired_status_archives_for_cleanup', { p_limit: limit });
  if (error) throw error;
  let cleaned = 0;
  let failed = 0;
  for (const item of expired || []) {
    if (item.source_media_path) {
      const { error: sourceError } = await admin.storage.from('status-media').remove([item.source_media_path]);
      if (sourceError) { failed += 1; continue; }
    }
    if (item.media_path) {
      const { error: archiveError } = await admin.storage.from('status-archive').remove([item.media_path]);
      if (archiveError) { failed += 1; continue; }
    }
    const { data: deleted, error: deleteError } = await admin.rpc('delete_status_archive', {
      p_owner_id: item.owner_id,
      p_archive_id: item.archive_id,
    });
    if (deleteError || !deleted) { failed += 1; continue; }
    cleaned += 1;
  }
  return { cleaned, failed };
}

module.exports = { runStatusArchiveRetentionCleanup };
