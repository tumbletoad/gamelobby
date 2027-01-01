import { subscribe } from 'node:diagnostics_channel'

// Count requests that reached the actual host, including conditional revalidations.
subscribe('http.server.request.start', ({ request }) => {
  if (request.url.startsWith('/files/')) process.send?.(request.url)
})
