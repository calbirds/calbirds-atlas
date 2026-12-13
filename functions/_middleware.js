// The *.pages.dev address of this project is switched off: the site answers only on its own domain,
// where the zone's protections apply.
export async function onRequest({ request, next }) {
  if (new URL(request.url).hostname.endsWith('.pages.dev')) {
    return new Response('This is not the web page you are looking for', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
    })
  }
  return next()
}
