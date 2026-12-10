// Only these labels may leave the private directory.
export const reasonLabels = Object.freeze({
  topic: 'Same narrow focus',
  related: 'Related work',
  wants: 'Fits who you want to meet',
  wantedBy: 'Looking for what you do',
  helped: 'Could help your work',
  helps: 'You could help them',
  ground: 'Shared pastime',
});
export const MATCH_REASONS = Object.freeze(Object.values(reasonLabels));
