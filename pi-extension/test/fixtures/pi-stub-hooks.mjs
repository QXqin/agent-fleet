// Module hooks for the gate's unit tests: pi's package resolves to pi-stub.mjs.
export async function resolve(specifier, context, next) {
  if (specifier === '@earendil-works/pi-coding-agent') return { url: new URL('./pi-stub.mjs', import.meta.url).href, shortCircuit: true }
  return next(specifier, context)
}
