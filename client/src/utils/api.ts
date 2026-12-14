/**
 * Build a request URL for this app's own API. Everything ends up same-origin under /api/, so values
 * that came from user input or storage can only ever change the query or an encoded path segment.
 */
export function apiUrl(
  pathname: string,
  query?: URLSearchParams | Record<string, string | number | boolean | null | undefined>
): string {
  const url = new URL(pathname, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/')) {
    throw new Error(`Refusing to request ${url.href}`);
  }
  const params = query instanceof URLSearchParams ? query : new URLSearchParams();
  if (query && !(query instanceof URLSearchParams)) {
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) params.set(name, String(value));
    }
  }
  for (const [name, value] of params) url.searchParams.append(name, value);
  return `${url.pathname}${url.search}`;
}
