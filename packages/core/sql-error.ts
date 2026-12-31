/** A statement the guard refuses, in words for whoever wrote it. */
export class TraceSqlError extends Error {
  /**
   * @param capability the vector view, table function or function the query used while
   * embeddings were off, so the server can say why they are off; null for every other rejection.
   */
  constructor(
    message: string,
    readonly position: number | null = null,
    readonly capability: string | null = null,
  ) {
    super(message);
  }
}
/** A rejection that names what does not exist and what to use, so nothing need be added. */
export class UnknownNameError extends TraceSqlError {}
