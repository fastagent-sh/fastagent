/**
 * Translate `create-fastagent` CLI arguments into the equivalent `fastagent` argv array.
 * Keeps `--version`/`-V` at the top level and forwards everything else to `fastagent init`,
 * forgiving an accidental leading `init` argument.
 */
export function createFastagentArgv(argv: readonly string[]): string[] {
  const [node = "node", bin = "create-fastagent", ...rest] = argv;
  if (rest.length === 1 && (rest[0] === "--version" || rest[0] === "-V")) {
    return [node, bin, "--version"];
  }
  const forwarded = rest[0] === "init" ? rest.slice(1) : rest;
  return [node, bin, "init", ...forwarded];
}
