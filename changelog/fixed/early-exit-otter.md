Stop waiting for unused workflow history downloads when a concurrent `WorkflowClient.list().intoHistories()` consumer exits early. Source iterator cleanup is still awaited.
