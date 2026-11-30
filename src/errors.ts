/**
 * A problem with what the user gave the tool (a flag, a directory, a config or cache file).
 * The CLI prints its message as one line, without a stack: the stack would point at specgap, not at the cause.
 */
export class UserError extends Error {
  override name = "UserError";
}
