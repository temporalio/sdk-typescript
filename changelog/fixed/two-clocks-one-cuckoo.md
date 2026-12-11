With `reuseV8Context` enabled, calling `clearTimeout` in one Workflow run no longer cancels a timer in another run that shares the same V8 context.
