export type SyncDrainStage =
  | 'queue-read'
  | 'pool-connect'
  | 'pool-idle'
  | 'slot-lock'
  | 'issue-lock'
  | 'issue-unlock'
  | 'slot-unlock';
