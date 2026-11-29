// Paliers de rappel d'expiration. Le jour même / après expiration (palier 0) est toujours actif.

export const REMINDER_STAGES = [30, 7, 1];

// Paliers actifs à partir des réglages partagés (champ absent = activé)
export function activeStages(reminders) {
  const r = reminders && typeof reminders === 'object' ? reminders : {};
  return REMINDER_STAGES.filter((d) => r[`d${d}`] !== false);
}

// Plus petit palier atteint parmi les paliers actifs, ou null
export function expiryStageFor(days, stages = REMINDER_STAGES) {
  if (days <= 0) return 0;
  const reached = stages.filter((s) => days <= s);
  return reached.length ? Math.min(...reached) : null;
}
