/**
 * The address without the slashes it ends in. Done without a regular
 * expression: /\/+$/ takes quadratic time on a string of many slashes.
 */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}
