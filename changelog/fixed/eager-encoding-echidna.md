Fix Workflow Streams client dropping buffered batches when one published value fails payload conversion by converting and wire-encoding values synchronously in `publish()`.
