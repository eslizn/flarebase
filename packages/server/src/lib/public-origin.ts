export function resolvePublicRequestOrigin(request: { readonly url: string }): string {
  return new URL(request.url).origin;
}
