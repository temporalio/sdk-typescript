use std::str::FromStr as _;
use std::time::Duration;
use std::{collections::HashMap, sync::Arc};

use neon::prelude::*;
use tonic::metadata::{BinaryMetadataValue, MetadataKey};

use temporalio_sdk_core::CoreRuntime;

use bridge_macros::{TryFromJs, js_function};
use temporalio_client::{Connection, errors::ClientConnectError};

use crate::runtime::Runtime;
use crate::{helpers::*, runtime::RuntimeExt as _};

pub fn init(cx: &mut neon::prelude::ModuleContext) -> neon::prelude::NeonResult<()> {
    cx.export_function("newClient", client_new)?;
    cx.export_function("clientUpdateHeaders", client_update_headers)?;
    cx.export_function("clientUpdateApiKey", client_update_api_key)?;
    cx.export_function(
        "clientSendWorkflowServiceRequest",
        client_send_workflow_service_request,
    )?;
    cx.export_function(
        "clientSendOperatorServiceRequest",
        client_send_operator_service_request,
    )?;
    cx.export_function(
        "clientSendTestServiceRequest",
        client_send_test_service_request,
    )?;
    cx.export_function(
        "clientSendHealthServiceRequest",
        client_send_health_service_request,
    )?;
    cx.export_function("clientClose", client_close)?;

    Ok(())
}

pub struct Client {
    // These fields are pub because they are accessed from Worker::new
    pub(crate) core_runtime: Arc<CoreRuntime>,
    pub(crate) core_connection: Connection,
}

/// Create a connected gRPC client which can be used to initialize workers.
#[js_function]
pub fn client_new(
    runtime: OpaqueInboundHandle<Runtime>,
    config: config::ClientOptions,
) -> BridgeResult<BridgeFuture<OpaqueOutboundHandle<Client>>> {
    let runtime = runtime.borrow()?.core_runtime.clone();
    let metric_meter = runtime.telemetry().get_temporal_metric_meter();
    let options = config.into_connection_options(metric_meter)?;

    runtime.clone().future_to_promise(async move {
        let core_connection = match Connection::connect(options).await {
            Ok(conn) => conn,
            Err(ClientConnectError::InvalidHeaders(e)) => Err(BridgeError::TypeError {
                message: format!("Invalid metadata key: {e}"),
                field: None,
            })?,
            Err(ClientConnectError::SystemInfoCallError(e)) => Err(BridgeError::TransportError(
                format!("Failed to call GetSystemInfo: {e}"),
            ))?,
            Err(ClientConnectError::TonicTransportError(e)) => {
                Err(BridgeError::TransportError(format!("{e:?}")))?
            }
            Err(ClientConnectError::InvalidUri(e)) => Err(BridgeError::TypeError {
                message: e.to_string(),
                field: None,
            })?,
            Err(e) => Err(BridgeError::TransportError(format!("{e:?}")))?,
        };

        Ok(OpaqueOutboundHandle::new(Client {
            core_runtime: runtime,
            core_connection,
        }))
    })
}

/// Update a Client's HTTP request headers
#[js_function]
pub fn client_update_headers(
    client: OpaqueInboundHandle<Client>,
    headers: HashMap<String, MetadataValue>,
) -> BridgeResult<()> {
    let (ascii_headers, bin_headers) = config::partition_headers(Some(headers));
    client
        .borrow()?
        .core_connection
        .set_headers(ascii_headers.unwrap_or_default())
        .map_err(|err| BridgeError::TypeError {
            message: format!("Invalid metadata key: {err}"),
            field: None,
        })?;
    client
        .borrow()?
        .core_connection
        .set_binary_headers(bin_headers.unwrap_or_default())
        .map_err(|err| BridgeError::TypeError {
            message: format!("Invalid metadata key: {err}"),
            field: None,
        })?;
    Ok(())
}

/// Update a Client's API key
#[js_function]
pub fn client_update_api_key(client: OpaqueInboundHandle<Client>, key: String) -> BridgeResult<()> {
    client.borrow()?.core_connection.set_api_key(Some(key));
    Ok(())
}

#[js_function]
pub fn client_close(client: OpaqueInboundHandle<Client>) -> BridgeResult<()> {
    // Just drop the client; there's actually no "close" method on Client.
    let _ = client.take()?;
    Ok(())
}

// Just drop the client, there's really nothing more to do.
impl MutableFinalize for Client {}

////////////////////////////////////////////////////////////////////////////////////////////////////

#[derive(Debug, TryFromJs)]
pub struct RpcCall {
    pub rpc: String,
    pub req: Vec<u8>,
    pub retry: bool,
    pub metadata: HashMap<String, MetadataValue>,
    pub timeout: Option<Duration>,
}

#[derive(Debug, Clone, TryFromJs)]
pub enum MetadataValue {
    Ascii { value: String },
    Binary { value: Vec<u8> },
}

/// Send a request to the Workflow Service using the provided Client
#[js_function]
pub fn client_send_workflow_service_request(
    client: OpaqueInboundHandle<Client>,
    call: RpcCall,
) -> BridgeResult<BridgeFuture<Vec<u8>>> {
    let client = client.borrow()?;
    let core_runtime = client.core_runtime.clone();
    let core_connection = client.core_connection.clone();

    // FIXME: "large future with a size of 18560 bytes"
    core_runtime.future_to_promise(async move {
        client_invoke_workflow_service(core_connection, call).await
    })
}

/// Send a request to the Operator Service using the provided Client
#[js_function]
pub fn client_send_operator_service_request(
    client: OpaqueInboundHandle<Client>,
    call: RpcCall,
) -> BridgeResult<BridgeFuture<Vec<u8>>> {
    let client = client.borrow()?;
    let core_runtime = client.core_runtime.clone();
    let core_connection = client.core_connection.clone();

    core_runtime.future_to_promise(async move {
        client_invoke_operator_service(core_connection, call).await
    })
}

/// Send a request to the Test Service using the provided Client
#[js_function]
pub fn client_send_test_service_request(
    client: OpaqueInboundHandle<Client>,
    call: RpcCall,
) -> BridgeResult<BridgeFuture<Vec<u8>>> {
    let client = client.borrow()?;
    let core_runtime = client.core_runtime.clone();
    let core_connection = client.core_connection.clone();

    core_runtime
        .future_to_promise(async move { client_invoke_test_service(core_connection, call).await })
}

/// Send a request to the Health Service using the provided Client
#[js_function]
pub fn client_send_health_service_request(
    client: OpaqueInboundHandle<Client>,
    call: RpcCall,
) -> BridgeResult<BridgeFuture<Vec<u8>>> {
    let client = client.borrow()?;
    let core_runtime = client.core_runtime.clone();
    let core_connection = client.core_connection.clone();

    core_runtime
        .future_to_promise(async move { client_invoke_health_service(core_connection, call).await })
}

/// Indicates that a gRPC request failed
const SERVICE_ERROR: &str = "ServiceError";

impl TryIntoJs for tonic::Status {
    type Output = JsError;
    fn try_into_js<'cx>(self, cx: &mut impl Context<'cx>) -> JsResult<'cx, Self::Output> {
        let jsmetadata = cx.empty_object();

        let details = self.details();
        if !details.is_empty() {
            jsmetadata.set_property_from(cx, "grpc-status-details-bin", details)?;
        }

        let metadata = self.metadata().clone();
        for (k, v) in &metadata.into_headers() {
            let k: &str = k.as_ref();
            if k.ends_with("-bin") {
                jsmetadata.set_property_from(cx, k, v.as_bytes())?;
            } else {
                jsmetadata.set_property_from(cx, k, v.to_str().unwrap())?;
            }
        }

        let jserr = cx.error(self.message())?;
        jserr.set_property_from(cx, "name", SERVICE_ERROR)?;
        jserr.set_property_from(cx, "code", self.code() as u32)?;
        jserr.set_property(cx, "metadata", jsmetadata)?;

        Ok(jserr)
    }
}

macro_rules! rpc_call {
    ($connection:ident, $call:ident, $call_name:ident) => {
        rpc_call!($connection, $call, $call_name, workflow_service)
    };
    ($connection:ident, $call:ident, $call_name:ident, $service_accessor:ident) => {
        if $call.retry {
            rpc_resp($connection.$call_name(rpc_req($call)?).await)
        } else {
            rpc_resp(
                $connection
                    .$service_accessor()
                    .$call_name(rpc_req($call)?)
                    .await,
            )
        }
    };
}

// FIXME: "this function may allocate 1400106 bytes on the stack"
#[allow(clippy::cognitive_complexity)]
#[allow(clippy::large_stack_frames)]
#[allow(clippy::too_many_lines)]
async fn client_invoke_workflow_service(
    mut connection: Connection,
    call: RpcCall,
) -> BridgeResult<Vec<u8>> {
    use temporalio_client::grpc::WorkflowService;

    match call.rpc.as_str() {
        "CountActivityExecutions" => rpc_call!(connection, call, count_activity_executions),
        "CountSchedules" => rpc_call!(connection, call, count_schedules),
        "CountWorkers" => rpc_call!(connection, call, count_workers),
        "CountWorkflowExecutions" => rpc_call!(connection, call, count_workflow_executions),
        "CountNexusOperationExecutions" => {
            rpc_call!(connection, call, count_nexus_operation_executions)
        }
        "CreateSchedule" => rpc_call!(connection, call, create_schedule),
        "CreateWorkerDeployment" => rpc_call!(connection, call, create_worker_deployment),
        "CreateWorkerDeploymentVersion" => {
            rpc_call!(connection, call, create_worker_deployment_version)
        }
        "CreateWorkflowRule" => rpc_call!(connection, call, create_workflow_rule),
        "DeleteActivityExecution" => rpc_call!(connection, call, delete_activity_execution),
        "DeleteNexusOperationExecution" => {
            rpc_call!(connection, call, delete_nexus_operation_execution)
        }
        "DeleteSchedule" => rpc_call!(connection, call, delete_schedule),
        "DeleteWorkerDeployment" => rpc_call!(connection, call, delete_worker_deployment),
        "DeleteWorkerDeploymentVersion" => {
            rpc_call!(connection, call, delete_worker_deployment_version)
        }
        "DeleteWorkflowExecution" => rpc_call!(connection, call, delete_workflow_execution),
        "DeleteWorkflowRule" => rpc_call!(connection, call, delete_workflow_rule),
        "DescribeBatchOperation" => rpc_call!(connection, call, describe_batch_operation),
        "DescribeActivityExecution" => rpc_call!(connection, call, describe_activity_execution),
        "DescribeDeployment" => rpc_call!(connection, call, describe_deployment),
        "DescribeNexusOperationExecution" => {
            rpc_call!(connection, call, describe_nexus_operation_execution)
        }
        "DescribeWorker" => rpc_call!(connection, call, describe_worker),
        "DeprecateNamespace" => rpc_call!(connection, call, deprecate_namespace),
        "DescribeNamespace" => rpc_call!(connection, call, describe_namespace),
        "DescribeSchedule" => rpc_call!(connection, call, describe_schedule),
        "DescribeTaskQueue" => rpc_call!(connection, call, describe_task_queue),
        "DescribeWorkerDeployment" => rpc_call!(connection, call, describe_worker_deployment),
        "DescribeWorkerDeploymentVersion" => {
            rpc_call!(connection, call, describe_worker_deployment_version)
        }
        "DescribeWorkflowExecution" => rpc_call!(connection, call, describe_workflow_execution),
        "DescribeWorkflowRule" => rpc_call!(connection, call, describe_workflow_rule),
        "ExecuteMultiOperation" => rpc_call!(connection, call, execute_multi_operation),
        "FetchWorkerConfig" => rpc_call!(connection, call, fetch_worker_config),
        "GetClusterInfo" => rpc_call!(connection, call, get_cluster_info),
        "GetCurrentDeployment" => rpc_call!(connection, call, get_current_deployment),
        "GetDeploymentReachability" => rpc_call!(connection, call, get_deployment_reachability),
        "GetSearchAttributes" => rpc_call!(connection, call, get_search_attributes),
        "GetSystemInfo" => rpc_call!(connection, call, get_system_info),
        "GetWorkerBuildIdCompatibility" => {
            rpc_call!(connection, call, get_worker_build_id_compatibility)
        }
        "GetWorkerTaskReachability" => rpc_call!(connection, call, get_worker_task_reachability),
        "GetWorkerVersioningRules" => rpc_call!(connection, call, get_worker_versioning_rules),
        "GetWorkflowExecutionHistory" => {
            rpc_call!(connection, call, get_workflow_execution_history)
        }
        "GetWorkflowExecutionHistoryReverse" => {
            rpc_call!(connection, call, get_workflow_execution_history_reverse)
        }
        "ListArchivedWorkflowExecutions" => {
            rpc_call!(connection, call, list_archived_workflow_executions)
        }
        "ListActivityExecutions" => rpc_call!(connection, call, list_activity_executions),
        "ListBatchOperations" => rpc_call!(connection, call, list_batch_operations),
        "ListClosedWorkflowExecutions" => {
            rpc_call!(connection, call, list_closed_workflow_executions)
        }
        "ListDeployments" => rpc_call!(connection, call, list_deployments),
        "ListNamespaces" => rpc_call!(connection, call, list_namespaces),
        "ListNexusOperationExecutions" => {
            rpc_call!(connection, call, list_nexus_operation_executions)
        }
        "ListOpenWorkflowExecutions" => rpc_call!(connection, call, list_open_workflow_executions),
        "ListScheduleMatchingTimes" => rpc_call!(connection, call, list_schedule_matching_times),
        "ListSchedules" => rpc_call!(connection, call, list_schedules),
        "ListTaskQueuePartitions" => rpc_call!(connection, call, list_task_queue_partitions),
        "ListWorkerDeployments" => rpc_call!(connection, call, list_worker_deployments),
        "ListWorkers" => rpc_call!(connection, call, list_workers),
        "ListWorkflowExecutions" => rpc_call!(connection, call, list_workflow_executions),
        "ListWorkflowRules" => rpc_call!(connection, call, list_workflow_rules),
        "PatchSchedule" => rpc_call!(connection, call, patch_schedule),
        "PauseActivity" => rpc_call!(connection, call, pause_activity),
        "PauseActivityExecution" => rpc_call!(connection, call, pause_activity_execution),
        "PauseWorkflowExecution" => rpc_call!(connection, call, pause_workflow_execution),
        "PollActivityExecution" => rpc_call!(connection, call, poll_activity_execution),
        "PollActivityTaskQueue" => rpc_call!(connection, call, poll_activity_task_queue),
        "PollNexusOperationExecution" => {
            rpc_call!(connection, call, poll_nexus_operation_execution)
        }
        "PollNexusTaskQueue" => rpc_call!(connection, call, poll_nexus_task_queue),
        "PollWorkflowExecutionTimeSkipping" => {
            rpc_call!(connection, call, poll_workflow_execution_time_skipping)
        }
        "PollWorkflowExecutionUpdate" => {
            rpc_call!(connection, call, poll_workflow_execution_update)
        }
        "PollWorkflowTaskQueue" => rpc_call!(connection, call, poll_workflow_task_queue),
        "QueryWorkflow" => rpc_call!(connection, call, query_workflow),
        "RecordActivityTaskHeartbeat" => {
            rpc_call!(connection, call, record_activity_task_heartbeat)
        }
        "RecordActivityTaskHeartbeatById" => {
            rpc_call!(connection, call, record_activity_task_heartbeat_by_id)
        }
        "RecordWorkerHeartbeat" => rpc_call!(connection, call, record_worker_heartbeat),
        "RegisterNamespace" => rpc_call!(connection, call, register_namespace),
        "RequestCancelActivityExecution" => {
            rpc_call!(connection, call, request_cancel_activity_execution)
        }
        "RequestCancelNexusOperationExecution" => {
            rpc_call!(connection, call, request_cancel_nexus_operation_execution)
        }
        "RequestCancelWorkflowExecution" => {
            rpc_call!(connection, call, request_cancel_workflow_execution)
        }
        "ResetActivity" => rpc_call!(connection, call, reset_activity),
        "ResetActivityExecution" => rpc_call!(connection, call, reset_activity_execution),
        "ResetStickyTaskQueue" => rpc_call!(connection, call, reset_sticky_task_queue),
        "ResetWorkflowExecution" => rpc_call!(connection, call, reset_workflow_execution),
        "RespondActivityTaskCanceled" => {
            rpc_call!(connection, call, respond_activity_task_canceled)
        }
        "RespondActivityTaskCanceledById" => {
            rpc_call!(connection, call, respond_activity_task_canceled_by_id)
        }
        "RespondActivityTaskCompleted" => {
            rpc_call!(connection, call, respond_activity_task_completed)
        }
        "RespondActivityTaskCompletedById" => {
            rpc_call!(connection, call, respond_activity_task_completed_by_id)
        }
        "RespondActivityTaskFailed" => rpc_call!(connection, call, respond_activity_task_failed),
        "RespondActivityTaskFailedById" => {
            rpc_call!(connection, call, respond_activity_task_failed_by_id)
        }
        "RespondNexusTaskCompleted" => rpc_call!(connection, call, respond_nexus_task_completed),
        "RespondNexusTaskFailed" => rpc_call!(connection, call, respond_nexus_task_failed),
        "RespondQueryTaskCompleted" => rpc_call!(connection, call, respond_query_task_completed),
        "RespondWorkflowTaskCompleted" => {
            rpc_call!(connection, call, respond_workflow_task_completed)
        }
        "RespondWorkflowTaskFailed" => rpc_call!(connection, call, respond_workflow_task_failed),
        "ScanWorkflowExecutions" => rpc_call!(connection, call, scan_workflow_executions),
        "SetCurrentDeployment" => rpc_call!(connection, call, set_current_deployment),
        "SetWorkerDeploymentCurrentVersion" => {
            rpc_call!(connection, call, set_worker_deployment_current_version)
        }
        "SetWorkerDeploymentManager" => rpc_call!(connection, call, set_worker_deployment_manager),
        "SetWorkerDeploymentRampingVersion" => {
            rpc_call!(connection, call, set_worker_deployment_ramping_version)
        }
        "ShutdownWorker" => rpc_call!(connection, call, shutdown_worker),
        "SignalWithStartWorkflowExecution" => {
            rpc_call!(connection, call, signal_with_start_workflow_execution)
        }
        "SignalWorkflowExecution" => rpc_call!(connection, call, signal_workflow_execution),
        "StartActivityExecution" => rpc_call!(connection, call, start_activity_execution),
        "StartWorkflowExecution" => rpc_call!(connection, call, start_workflow_execution),
        "StartBatchOperation" => rpc_call!(connection, call, start_batch_operation),
        "StartNexusOperationExecution" => {
            rpc_call!(connection, call, start_nexus_operation_execution)
        }
        "StopBatchOperation" => rpc_call!(connection, call, stop_batch_operation),
        "TerminateActivityExecution" => rpc_call!(connection, call, terminate_activity_execution),
        "TerminateNexusOperationExecution" => {
            rpc_call!(connection, call, terminate_nexus_operation_execution)
        }
        "TerminateWorkflowExecution" => rpc_call!(connection, call, terminate_workflow_execution),
        "TriggerWorkflowRule" => rpc_call!(connection, call, trigger_workflow_rule),
        "UnpauseActivity" => rpc_call!(connection, call, unpause_activity),
        "UnpauseActivityExecution" => rpc_call!(connection, call, unpause_activity_execution),
        "UnpauseWorkflowExecution" => rpc_call!(connection, call, unpause_workflow_execution),
        "UpdateActivityExecutionOptions" => {
            rpc_call!(connection, call, update_activity_execution_options)
        }
        "UpdateActivityOptions" => rpc_call!(connection, call, update_activity_options),
        "UpdateNamespace" => rpc_call!(connection, call, update_namespace),
        "UpdateSchedule" => rpc_call!(connection, call, update_schedule),
        "UpdateWorkerConfig" => rpc_call!(connection, call, update_worker_config),
        "UpdateWorkerDeploymentVersionComputeConfig" => rpc_call!(
            connection,
            call,
            update_worker_deployment_version_compute_config
        ),
        "UpdateWorkerDeploymentVersionMetadata" => {
            rpc_call!(connection, call, update_worker_deployment_version_metadata)
        }
        "UpdateTaskQueueConfig" => rpc_call!(connection, call, update_task_queue_config),
        "UpdateWorkflowExecution" => rpc_call!(connection, call, update_workflow_execution),
        "UpdateWorkflowExecutionOptions" => {
            rpc_call!(connection, call, update_workflow_execution_options)
        }
        "UpdateWorkerBuildIdCompatibility" => {
            rpc_call!(connection, call, update_worker_build_id_compatibility)
        }
        "UpdateWorkerVersioningRules" => {
            rpc_call!(connection, call, update_worker_versioning_rules)
        }
        "ValidateWorkerDeploymentVersionComputeConfig" => {
            rpc_call!(
                connection,
                call,
                validate_worker_deployment_version_compute_config
            )
        }
        _ => Err(BridgeError::TypeError {
            field: None,
            message: format!("Unknown RPC call {}", call.rpc),
        }),
    }
}

#[allow(clippy::cognitive_complexity)]
async fn client_invoke_operator_service(
    mut connection: Connection,
    call: RpcCall,
) -> BridgeResult<Vec<u8>> {
    use temporalio_client::grpc::OperatorService;

    match call.rpc.as_str() {
        "AddOrUpdateRemoteCluster" => {
            rpc_call!(
                connection,
                call,
                add_or_update_remote_cluster,
                operator_service
            )
        }
        "AddSearchAttributes" => {
            rpc_call!(connection, call, add_search_attributes, operator_service)
        }
        "CreateNexusEndpoint" => {
            rpc_call!(connection, call, create_nexus_endpoint, operator_service)
        }
        "DeleteNamespace" => {
            rpc_call!(connection, call, delete_namespace, operator_service)
        }
        "DeleteNexusEndpoint" => {
            rpc_call!(connection, call, delete_nexus_endpoint, operator_service)
        }
        "DescribeNamespaceRestore" => {
            rpc_call!(connection, call, describe_namespace_restore, operator_service)
        }
        "GetNexusEndpoint" => rpc_call!(connection, call, get_nexus_endpoint, operator_service),
        "ListClusters" => rpc_call!(connection, call, list_clusters, operator_service),
        "ListNexusEndpoints" => rpc_call!(connection, call, list_nexus_endpoints, operator_service),
        "ListSearchAttributes" => {
            rpc_call!(connection, call, list_search_attributes, operator_service)
        }
        "RemoveRemoteCluster" => {
            rpc_call!(connection, call, remove_remote_cluster, operator_service)
        }
        "RemoveSearchAttributes" => {
            rpc_call!(connection, call, remove_search_attributes, operator_service)
        }
        "RestoreNamespace" => {
            rpc_call!(connection, call, restore_namespace, operator_service)
        }
        "SoftDeleteNamespace" => {
            rpc_call!(connection, call, soft_delete_namespace, operator_service)
        }
        "UpdateNexusEndpoint" => {
            rpc_call!(connection, call, update_nexus_endpoint, operator_service)
        }
        _ => Err(BridgeError::TypeError {
            field: None,
            message: format!("Unknown RPC call {}", call.rpc),
        }),
    }
}

async fn client_invoke_test_service(
    mut connection: Connection,
    call: RpcCall,
) -> BridgeResult<Vec<u8>> {
    use temporalio_client::grpc::TestService;

    match call.rpc.as_str() {
        "GetCurrentTime" => rpc_call!(connection, call, get_current_time, test_service),
        "LockTimeSkipping" => rpc_call!(connection, call, lock_time_skipping, test_service),
        "SleepUntil" => rpc_call!(connection, call, sleep_until, test_service),
        "Sleep" => rpc_call!(connection, call, sleep, test_service),
        "UnlockTimeSkippingWithSleep" => {
            rpc_call!(
                connection,
                call,
                unlock_time_skipping_with_sleep,
                test_service
            )
        }
        "UnlockTimeSkipping" => rpc_call!(connection, call, unlock_time_skipping, test_service),
        _ => Err(BridgeError::TypeError {
            field: None,
            message: format!("Unknown RPC call {}", call.rpc),
        }),
    }
}

async fn client_invoke_health_service(
    mut connection: Connection,
    call: RpcCall,
) -> BridgeResult<Vec<u8>> {
    use temporalio_client::grpc::HealthService;

    match call.rpc.as_str() {
        "Check" => rpc_call!(connection, call, check, health_service),
        // Intentionally ignore 'watch' because it's a streaming method, which is not currently
        // supported by the macro and client-side code, and not needed anyway for any SDK use case.
        _ => Err(BridgeError::TypeError {
            field: None,
            message: format!("Unknown RPC call {}", call.rpc),
        }),
    }
}

fn rpc_req<P: prost::Message + Default>(call: RpcCall) -> BridgeResult<tonic::Request<P>> {
    let proto = P::decode(&*call.req).map_err(|err| BridgeError::TypeError {
        field: None,
        message: format!("Cannot decode response from buffer: {err:?}"),
    })?;

    let mut req = tonic::Request::new(proto);
    for (k, v) in call.metadata {
        match v {
            MetadataValue::Ascii { value: v } => {
                req.metadata_mut().insert(
                    MetadataKey::from_str(k.as_str()).map_err(|err| BridgeError::TypeError {
                        field: None,
                        message: format!("Invalid metadata key: {err}"),
                    })?,
                    v.parse().map_err(|err| BridgeError::TypeError {
                        field: None,
                        message: format!("Invalid metadata value: {err}"),
                    })?,
                );
            }
            MetadataValue::Binary { value: v } => {
                req.metadata_mut().insert_bin(
                    MetadataKey::from_str(k.as_str()).map_err(|err| BridgeError::TypeError {
                        field: None,
                        message: format!("Invalid metadata key: {err}"),
                    })?,
                    BinaryMetadataValue::from_bytes(&v),
                );
            }
        }
    }

    if let Some(timeout) = call.timeout {
        req.set_timeout(timeout);
    }

    Ok(req)
}

fn rpc_resp<P>(res: Result<tonic::Response<P>, tonic::Status>) -> BridgeResult<Vec<u8>>
where
    P: prost::Message + Default,
{
    match res {
        Ok(resp) => Ok(resp.get_ref().encode_to_vec()),
        Err(err) => Err(BridgeError::from(err)),
    }
}

////////////////////////////////////////////////////////////////////////////////////////////////////

mod config {
    use std::collections::HashMap;
    use std::time::Duration;

    use temporalio_client::{
        ClientKeepAliveOptions, ClientTlsOptions as CoreClientTlsOptions, ConnectionOptions,
        DnsLoadBalancingOptions, GrpcCompression as CoreGrpcCompression, HttpConnectProxyOptions,
        PayloadLimitsOptions, TlsOptions as CoreTlsOptions,
    };
    use temporalio_common::telemetry::metrics::TemporalMeter;
    use temporalio_sdk_core::Url;
    use tracing::warn;

    use bridge_macros::TryFromJs;

    use crate::{
        client::MetadataValue,
        helpers::{BridgeError, BridgeResult},
    };

    #[derive(Debug, Clone, TryFromJs)]
    pub(super) struct ClientOptions {
        target_url: Url,
        client_name: String,
        client_version: String,
        tls: Option<TlsOptions>,
        http_connect_proxy: Option<HttpConnectProxy>,
        dns_load_balancing_config: Option<DnsLoadBalancingConfig>,
        grpc_compression: Option<GrpcCompressionConfig>,
        keep_alive: Option<KeepAliveConfig>,
        connect_timeout: Option<Duration>,
        headers: Option<HashMap<String, MetadataValue>>,
        api_key: Option<String>,
        disable_error_code_metric_tags: bool,
        payloads_warn_size: u64,
        memo_warn_size: u64,
    }

    #[derive(Debug, Clone, TryFromJs)]
    #[allow(clippy::struct_field_names)]
    struct TlsOptions {
        domain: Option<String>,
        server_root_ca_cert: Option<Vec<u8>>,
        client_tls_options: Option<TlsOptionsClientCertPair>,
        verification_server_names: Option<Vec<String>>,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct TlsOptionsClientCertPair {
        client_cert: Vec<u8>,
        client_private_key: Vec<u8>,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct HttpConnectProxy {
        target_host: String,
        basic_auth: Option<HttpConnectProxyBasicAuth>,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct HttpConnectProxyBasicAuth {
        username: String,
        password: String,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct DnsLoadBalancingConfig {
        resolution_interval_millis: u64,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct GrpcCompressionConfig {
        codec: String,
    }

    #[derive(Debug, Clone, TryFromJs)]
    struct KeepAliveConfig {
        interval: Duration,
        timeout: Duration,
    }

    impl ClientOptions {
        pub(super) fn into_connection_options(
            self,
            metrics_meter: Option<TemporalMeter>,
        ) -> BridgeResult<ConnectionOptions> {
            let (ascii_headers, bin_headers) = partition_headers(self.headers);
            let has_http_connect_proxy = self.http_connect_proxy.is_some();
            // Core rejects DNS load balancing alongside an HTTP CONNECT proxy, so
            // suppress DNS LB whenever a proxy is configured to keep the
            // pre-existing behavior even if a caller leaves the default.
            let dns_load_balancing = if has_http_connect_proxy {
                if self.dns_load_balancing_config.is_some() {
                    warn!("Disabling DNS load balancing because http_connect_proxy is set");
                }
                None
            } else {
                self.dns_load_balancing_config.map(Into::into)
            };
            let http_connect_proxy = self.http_connect_proxy.map(Into::into);
            let grpc_compression = self
                .grpc_compression
                .map_or(Ok(CoreGrpcCompression::Gzip), TryInto::try_into)?;

            Ok(ConnectionOptions::new(self.target_url)
                .client_name(self.client_name)
                .client_version(self.client_version)
                .maybe_tls_options(self.tls.map(TryInto::try_into).transpose()?)
                .maybe_http_connect_proxy(http_connect_proxy)
                .dns_load_balancing(dns_load_balancing)
                .grpc_compression(grpc_compression)
                .keep_alive(self.keep_alive.map(Into::into))
                .maybe_connect_timeout(self.connect_timeout)
                .maybe_headers(ascii_headers)
                .maybe_binary_headers(bin_headers)
                .maybe_api_key(self.api_key)
                .maybe_metrics_meter(metrics_meter)
                .disable_error_code_metric_tags(self.disable_error_code_metric_tags)
                .payload_limits(
                    PayloadLimitsOptions::builder()
                        .payloads_warn_size(self.payloads_warn_size)
                        .memo_warn_size(self.memo_warn_size)
                        .build(),
                )
                // identity -- skipped: will be set on worker
                // retry_config -- skipped: worker overrides anyway
                // override_origin -- skipped: will default to tls_cfg.domain
                // skip_get_system_info -- skipped: defaults to false; is there any reason to set this?
                .build())
        }
    }

    impl From<KeepAliveConfig> for ClientKeepAliveOptions {
        fn from(val: KeepAliveConfig) -> Self {
            Self::builder()
                .interval(val.interval)
                .timeout(val.timeout)
                .build()
        }
    }

    impl TryFrom<GrpcCompressionConfig> for CoreGrpcCompression {
        type Error = BridgeError;

        fn try_from(val: GrpcCompressionConfig) -> Result<Self, Self::Error> {
            match val.codec.as_str() {
                "gzip" => Ok(Self::Gzip),
                "none" => Ok(Self::None),
                codec => Err(BridgeError::InvalidVariant {
                    enum_name: "GrpcCompressionConfig".to_string(),
                    variant: codec.to_string(),
                }),
            }
        }
    }

    impl TryFrom<TlsOptions> for CoreTlsOptions {
        type Error = BridgeError;

        fn try_from(val: TlsOptions) -> Result<Self, Self::Error> {
            let mut server_root_ca_cert = val.server_root_ca_cert;
            let server_cert_verifier = match val.verification_server_names {
                None => None,
                Some(names) => {
                    // The verifier owns the root store; Core ignores `server_root_ca_cert`
                    // when a custom verifier is set.
                    let ca_cert =
                        server_root_ca_cert
                            .take()
                            .ok_or_else(|| BridgeError::TypeError {
                                field: Some("verificationServerNames".to_string()),
                                message: "requires serverRootCACertificate to be set".to_string(),
                            })?;
                    Some(super::tls_verifier::fixed_server_names_verifier(
                        &names, &ca_cert,
                    )?)
                }
            };
            Ok(Self::builder()
                .maybe_domain(val.domain)
                .maybe_server_root_ca_cert(server_root_ca_cert)
                .maybe_client_tls_options(val.client_tls_options.map(|pair| {
                    CoreClientTlsOptions::builder()
                        .client_cert(pair.client_cert)
                        .client_private_key(pair.client_private_key)
                        .build()
                }))
                .maybe_server_cert_verifier(server_cert_verifier)
                .build())
        }
    }

    impl From<HttpConnectProxy> for HttpConnectProxyOptions {
        fn from(val: HttpConnectProxy) -> Self {
            Self::new(val.target_host)
                .maybe_basic_auth(val.basic_auth.map(|auth| (auth.username, auth.password)))
                .build()
        }
    }

    impl From<DnsLoadBalancingConfig> for DnsLoadBalancingOptions {
        fn from(val: DnsLoadBalancingConfig) -> Self {
            let mut opts = Self::default();
            opts.resolution_interval = Duration::from_millis(val.resolution_interval_millis);
            opts
        }
    }

    #[allow(clippy::type_complexity)]
    pub(super) fn partition_headers(
        headers: Option<HashMap<String, MetadataValue>>,
    ) -> (
        Option<HashMap<String, String>>,
        Option<HashMap<String, Vec<u8>>>,
    ) {
        let Some(headers) = headers else {
            return (None, None);
        };
        let mut ascii_headers = HashMap::default();
        let mut bin_headers = HashMap::default();
        for (k, v) in headers {
            match v {
                MetadataValue::Ascii { value: v } => {
                    ascii_headers.insert(k, v);
                }
                MetadataValue::Binary { value: v } => {
                    bin_headers.insert(k, v);
                }
            }
        }
        (
            (!ascii_headers.is_empty()).then_some(ascii_headers),
            (!bin_headers.is_empty()).then_some(bin_headers),
        )
    }
}

////////////////////////////////////////////////////////////////////////////////////////////////////

mod tls_verifier {
    use std::sync::Arc;

    use temporalio_client::danger::ServerCertVerifier;
    use tokio_rustls::rustls::{
        self, DigitallySignedStruct, RootCertStore, SignatureScheme,
        client::{
            WebPkiServerVerifier,
            danger::{HandshakeSignatureValid, ServerCertVerified},
        },
        crypto::CryptoProvider,
        pki_types::{CertificateDer, ServerName, UnixTime, pem::PemObject},
    };

    use crate::helpers::BridgeError;

    fn type_error(message: String) -> BridgeError {
        BridgeError::TypeError {
            field: Some("verificationServerNames".to_string()),
            message,
        }
    }

    /// Builds a standard `WebPKI` verifier over the given root CA bundle that accepts the
    /// certificate if it is valid for any of `names`, rather than for the connection's
    /// server name. SNI and `:authority` keep following the connected host (or `domain`).
    pub(super) fn fixed_server_names_verifier(
        names: &[String],
        ca_cert_pem: &[u8],
    ) -> Result<Arc<dyn ServerCertVerifier>, BridgeError> {
        if names.is_empty() {
            return Err(type_error("must not be empty".to_string()));
        }
        let server_names = names
            .iter()
            .map(|name| {
                ServerName::try_from(name.to_owned())
                    .map_err(|err| type_error(format!("invalid server name '{name}': {err}")))
            })
            .collect::<Result<Vec<_>, _>>()?;

        let certs = CertificateDer::pem_slice_iter(ca_cert_pem)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| type_error(format!("invalid serverRootCACertificate PEM: {err:?}")))?;
        // Mirrors tonic's default (no custom verifier) path: unparsable certificates in
        // the bundle are skipped, and the process default provider wins when installed.
        let mut roots = RootCertStore::empty();
        roots.add_parsable_certificates(certs);
        // The process default provider if one is installed, else aws-lc-rs.
        // A `fips` build makes that provider the FIPS module.
        let provider = CryptoProvider::get_default()
            .cloned()
            .unwrap_or_else(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()));
        let inner = WebPkiServerVerifier::builder_with_provider(roots.into(), provider)
            .build()
            .map_err(|err| type_error(format!("failed building certificate verifier: {err}")))?;
        Ok(Arc::new(FixedServerNamesVerifier {
            inner,
            server_names,
        }))
    }

    /// Delegates to the standard `WebPKI` verifier, but verifies the certificate against
    /// fixed server names instead of the connection's server name. The first match wins.
    #[derive(Debug)]
    struct FixedServerNamesVerifier {
        inner: Arc<WebPkiServerVerifier>,
        server_names: Vec<ServerName<'static>>,
    }

    impl ServerCertVerifier for FixedServerNamesVerifier {
        fn verify_server_cert(
            &self,
            end_entity: &CertificateDer<'_>,
            intermediates: &[CertificateDer<'_>],
            _server_name: &ServerName<'_>,
            ocsp_response: &[u8],
            now: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            let mut first_err = None;
            for server_name in &self.server_names {
                match self.inner.verify_server_cert(
                    end_entity,
                    intermediates,
                    server_name,
                    ocsp_response,
                    now,
                ) {
                    Ok(verified) => return Ok(verified),
                    Err(err) => {
                        first_err.get_or_insert(err);
                    }
                }
            }
            Err(first_err.unwrap_or_else(|| {
                rustls::Error::General("no verification server names configured".to_string())
            }))
        }

        fn verify_tls12_signature(
            &self,
            message: &[u8],
            cert: &CertificateDer<'_>,
            dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            self.inner.verify_tls12_signature(message, cert, dss)
        }

        fn verify_tls13_signature(
            &self,
            message: &[u8],
            cert: &CertificateDer<'_>,
            dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            self.inner.verify_tls13_signature(message, cert, dss)
        }

        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            self.inner.supported_verify_schemes()
        }
    }
}
