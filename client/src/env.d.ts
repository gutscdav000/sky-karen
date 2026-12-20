interface ImportMetaEnv {
  /** Flight source when the URL has no `source` parameter; see `sourceFor`. */
  readonly VITE_DEFAULT_SOURCE?: string;
  /** The commit the client was built from (the release build sets it). */
  readonly VITE_COMMIT?: string;
}
