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

  await fetchAndRender();

  // fetchAndRender handles errors internally. Authentication failures clear
  // the saved connection, so polling must not restart after a failed login.
  const connected = Boolean(getConfig());
  if (connected) startAutoRefresh();

  return { status: connected ? "connected" : "disconnected" };
}
