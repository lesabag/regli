// Test shim for https://esm.sh/stripe: records every API call and never touches the
// network. Return values are synthetic.
function recorder(prefix: string): unknown {
  return new Proxy(() => {}, {
    get(_target, prop) {
      if (prop === 'then') return undefined
      return recorder(prefix ? `${prefix}.${String(prop)}` : String(prop))
    },
    apply(_target, _this, args) {
      globalThis.__edgeHarness.stripeCalls.push({ path: prefix, args })
      const n = globalThis.__edgeHarness.stripeCalls.length
      return Promise.resolve({ id: `harness_obj_${n}`, status: 'requires_capture', client_secret: `harness_secret_${n}`, data: [{ id: `harness_pm_${n}` }] })
    },
  })
}

export default class Stripe {
  constructor() {
    return recorder('') as Stripe
  }
}
