/** The one platform class the Workers use, so the code type-checks without the Workers type package. */
declare module 'cloudflare:workers' {
  export class WorkerEntrypoint<Env> {
    protected env: Env;
  }
}
