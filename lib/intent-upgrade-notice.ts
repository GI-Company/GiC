const key = 'gic-upgrade-prompt-dismissed';
const cooldown = 3 * 24 * 60 * 60 * 1000;
let dismissedAt = 0;

// This optional prompt must never interrupt a response that already spent quota.
export function shouldShowUpgradeNotice() {
  try {
    const saved = Number(localStorage.getItem(key) || 0);
    return Date.now() - Math.max(saved, dismissedAt) > cooldown;
  } catch {
    return false;
  }
}

export function rememberUpgradeDismissal() {
  dismissedAt = Date.now();
  try {
    localStorage.setItem(key, String(dismissedAt));
  } catch {
    // Keep the dismissal in memory when storage is full or blocked.
  }
}
