/**
 * Run the saved-connection branch of application startup.
 *
 * Keeping this orchestration separate from DOM wiring lets the startup
 * behavior be exercised with small test doubles instead of source matching.
 */
export async function initializeDashboard({
  loadConfig,
  consumeConfigCleanupWarning,
  onConfigCleanupWarning,
  loadActiveProfileId,
  renderCachedSummary,
  renderSkeleton,
  dashboard,
  fetchAndRender,
  onFetchError,
  getConfig,
  startAutoRefresh,
  renderConnectForm,
}) {
  const config = loadConfig();
  if (consumeConfigCleanupWarning()) onConfigCleanupWarning();

  if (!config) {
    renderConnectForm();
    return { status: "disconnected" };
  }

  const profileId = loadActiveProfileId() || "current";
  if (!renderCachedSummary(profileId)) renderSkeleton(dashboard, 6);

  try {
    await fetchAndRender();
  } catch (error) {
    // fetchAndRender reports expected API failures itself. Keep this boundary
    // for unexpected failures in rendering/error handling so startup can still
    // finish and the saved connection can be retried by auto-refresh.
    onFetchError(error);
  }

  // Authentication failures clear the saved connection, so polling must not
  // restart after a failed login. Unexpected failures leave it eligible to retry.
  const connected = Boolean(getConfig());
  if (connected) startAutoRefresh();

  return { status: connected ? "connected" : "disconnected" };
}
