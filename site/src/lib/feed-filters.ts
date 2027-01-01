/** The feed's Legislators view, narrowed to one level of government. */

export type Level = '' | 'federal' | 'state' | 'local';

export const LEVELS: [Level, string][] = [
  ['', 'All levels'],
  ['federal', 'Federal'],
  ['state', 'State'],
  ['local', 'Local'],
];
