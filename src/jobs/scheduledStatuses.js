async function runScheduledStatusDelivery({ admin, limit = 50 } = {}) {
  if (!admin) throw new Error('Supabase admin client is required');
  const { data, error } = await admin.rpc('deliver_due_scheduled_statuses', { p_limit: limit });
  if (error) throw error;
  const published = Number(data || 0);
  return { published };
}

module.exports = { runScheduledStatusDelivery };
