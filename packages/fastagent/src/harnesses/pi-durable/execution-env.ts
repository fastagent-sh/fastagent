/**
 * The agent's execution environment: pi-durable's local one, with the environment of every process it starts given
 * outright. Its own `inheritEnv` would add this process's whole environment to a command's, and the bash tool asks for
 * it on every call, so it is forced off here.
 */
import type { Context } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

type Exec = NodeExecutionEnv["exec"];

export type ProcessEnvSource = Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);

export class InstanceExecutionEnv extends NodeExecutionEnv {
  readonly #processEnv: ProcessEnvSource;

  constructor(options: { cwd: string; processEnv: ProcessEnvSource }) {
    super({ cwd: options.cwd });
    this.#processEnv = options.processEnv;
  }

  override exec(command: Parameters<Exec>[0], options: Parameters<Exec>[1], context: Context): ReturnType<Exec> {
    const resolvedEnv = typeof this.#processEnv === "function" ? this.#processEnv() : this.#processEnv;
    return super.exec(command, { ...options, inheritEnv: false, env: { ...resolvedEnv, ...options?.env } }, context);
  }
}
