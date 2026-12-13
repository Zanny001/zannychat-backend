const test = require('node:test');
const assert = require('node:assert/strict');
const { runStatusArchiveRetentionCleanup } = require('../src/jobs/statusArchiveRetention');

test('archive retention worker removes source and archive media before deleting metadata', async () => {
  const calls = [];
  const admin = {
    rpc: async (name, args) => {
      calls.push({ type: 'rpc', name, args });
      if (name === 'list_expired_status_archives_for_cleanup') {
        return { data: [{ owner_id: 'owner-1', archive_id: 'archive-1', media_path: 'owner-1/status-1/photo.jpg', source_media_path: 'owner-1/status-1/photo.jpg' }], error: null };
      }
      if (name === 'delete_status_archive') return { data: true, error: null };
      return { data: null, error: null };
    },
    storage: { from: (bucket) => ({ remove: async (paths) => { calls.push({ type: 'storage', bucket, paths }); return { error: null }; } }) },
  };
  assert.deepEqual(await runStatusArchiveRetentionCleanup({ admin, limit: 25 }), { cleaned: 1, failed: 0 });
  assert.deepEqual(calls.map((call) => call.type === 'storage' ? call.bucket : call.name), [
    'list_expired_status_archives_for_cleanup', 'status-media', 'status-archive', 'delete_status_archive',
  ]);
});

test('archive retention worker keeps metadata when media cleanup fails', async () => {
  let deleteCalled = false;
  const admin = {
    rpc: async (name) => name === 'list_expired_status_archives_for_cleanup'
      ? { data: [{ owner_id: 'owner-1', archive_id: 'archive-1', media_path: 'owner-1/status-1/photo.jpg', source_media_path: null }], error: null }
      : (deleteCalled = true, { data: true, error: null }),
    storage: { from: () => ({ remove: async () => ({ error: new Error('storage unavailable') }) }) },
  };
  assert.deepEqual(await runStatusArchiveRetentionCleanup({ admin }), { cleaned: 0, failed: 1 });
  assert.equal(deleteCalled, false);
});

test('archive retention worker requires an admin client', async () => {
  await assert.rejects(runStatusArchiveRetentionCleanup(), /Supabase admin client is required/);
});
