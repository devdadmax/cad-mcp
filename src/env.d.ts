// Tells the runtime types which module is the Worker entry, so `exports` and
// Durable Object namespaces are typed from it.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import('./index');
  }
}
