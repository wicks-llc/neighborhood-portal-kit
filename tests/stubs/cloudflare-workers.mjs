// Node stand-in for the workerd-only `cloudflare:workers` module, so unit tests can import src/index.ts.
export class WorkflowEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
