/** Code unit order of two strings, so sorted output does not depend on the locale. */
export const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
