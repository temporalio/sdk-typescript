import type { native } from '@temporalio/core-bridge';
import type { Duration } from '@temporalio/common/lib/time';
import { msOptionalToNumber, msToNumber } from '@temporalio/common/lib/time';
import {
  joinProtoHostPort,
  normalizeGrpcEndpointAddress,
  normalizeTlsConfig,
  parseHttpConnectProxyAddress,
  ProxyConfig,
  TLSConfig,
  validateVerificationServerNames,
} from '@temporalio/common/internal/internal-non-workflow';
import type { Metadata } from '@temporalio/client';
import pkg from './pkg';
import type { NativeConnectionPlugin } from './connection';

export { TLSConfig, ProxyConfig };

/**
 * Default warning threshold, in bytes, for outbound payload-bearing field size.
 * Mirrors the Temporal server's `limit.blobSize.warn` dynamic-config default.
 */
const DEFAULT_PAYLOADS_WARN_SIZE = 512 * 1024;

/**
 * Default warning threshold, in bytes, for outbound memo size.
 * Mirrors the Temporal server's `limit.memoSize.warn` dynamic-config default.
 */
const DEFAULT_MEMO_WARN_SIZE = 2 * 1024;

/**
 * DNS load balancing configuration.
 */
export interface DNSLoadBalancingConfig {
  /**
   * How often Core should re-resolve DNS records for the target host.
   */
  resolutionInterval: Duration;
}

/**
 * HTTP/2 keepalive configuration for a native connection.
 *
 * @experimental
 */
export interface KeepAliveConfig {
  /** Interval between HTTP/2 keepalive pings. */
  interval: Duration;

  /** Time to wait for a ping response before closing the connection. */
  timeout: Duration;
}

/**
 * Use gzip for transport-level gRPC compression.
 */
export interface GzipGrpcCompressionConfig {
  codec: 'gzip';
}

/**
 * Disable transport-level gRPC compression.
 */
export interface NoneGrpcCompressionConfig {
  codec: 'none';
}

/**
 * Transport-level gRPC compression configuration.
 */
export type GrpcCompressionConfig = GzipGrpcCompressionConfig | NoneGrpcCompressionConfig;

/**
 * Payload size-limit configuration for a connection.
 *
 * @experimental Payload size-limit enforcement is an experimental feature; APIs may change without notice.
 */
export interface PayloadLimitsConfig {
  /**
   * Warning threshold, in bytes, for the size of an outbound payload-bearing field. Over-threshold
   * fields are logged but still sent to the server. Set to `0` to disable.
   *
   * @default 512KiB
   */
  payloadsWarnSize?: number;

  /**
   * Warning threshold, in bytes, for outbound memo size. Over-threshold memos are logged but still
   * sent to the server. Set to `0` to disable.
   *
   * @default 2KiB
   */
  memoWarnSize?: number;
}

/**
 * The default Temporal Server's TCP port for public gRPC connections.
 */
const DEFAULT_TEMPORAL_GRPC_PORT = 7233;

export interface NativeConnectionOptions {
  /**
   * The address of the Temporal server to connect to, in `hostname:port` format.
   *
   * Port defaults to 7233. Raw IPv6 addresses must be wrapped in square brackets (e.g. `[ipv6]:port`).
   *
   * @default localhost:7233
   */
  address?: string;

  /**
   * TLS configuration options.
   *
   * Pass a falsy value to use a non-encrypted connection or `true` or `{}` to
   * connect with TLS without any customization.
   */
  tls?: TLSConfig | boolean | null;

  /**
   * Proxying configuration.
   */
  proxy?: ProxyConfig;

  /**
   * DNS load balancing configuration.
   *
   * When set, Core periodically re-resolves the target host's DNS records and
   * round-robins requests across the resolved addresses.
   *
   * Disabled by default. If {@link proxy} is also set, Core DNS load balancing
   * is disabled because the two options are mutually exclusive.
   */
  dnsLoadBalancingConfig?: DNSLoadBalancingConfig | null;

  /**
   * Transport-level gRPC compression configuration for Core service requests.
   *
   * Defaults to gzip, which compresses outbound request bodies and accepts
   * gzip-compressed responses. Set to `{ codec: 'none' }` to opt out.
   */
  grpcCompression?: GrpcCompressionConfig;

  /**
   * HTTP/2 keepalive configuration. Set to `false` to disable keepalive.
   *
   * Defaults to a 30-second ping interval and a 15-second response timeout.
   *
   * @experimental
   */
  keepAlive?: KeepAliveConfig | false;

  /**
   * Maximum time allowed to establish the TCP connection to the server, both when first connecting
   * and when reconnecting. A TLS handshake that stalls is not covered.
   *
   * Value is a number of milliseconds or a {@link https://www.npmjs.com/package/ms | ms-formatted string}.
   *
   * By default, no timeout is applied beyond those of the operating system.
   *
   * @experimental
   */
  connectTimeout?: Duration;

  /**
   * Optional mapping of gRPC metadata (HTTP headers) to send with each request to the server.
   *
   * Set statically at connection time, can be replaced later using {@link NativeConnection.setMetadata}.
   */
  metadata?: Metadata;

  /**
   * API key for Temporal. This becomes the "Authorization" HTTP header with "Bearer " prepended.
   * This is only set if RPC metadata doesn't already have an "authorization" key.
   */
  apiKey?: string;

  /**
   * If set to true, error code labels will not be included on request failure
   * metrics emitted by this Client.
   *
   * @default false
   */
  disableErrorCodeMetricTags?: boolean;

  /**
   * Payload size-limit options for this connection. If unset, defaults of 512KiB (payloads) and
   * 2KiB (memo) are used.
   *
   * @experimental Payload size-limit enforcement is an experimental feature; APIs may change without notice.
   */
  payloadLimits?: PayloadLimitsConfig;

  /**
   * List of plugins to register with the native connection.
   *
   * Plugins allow you to configure the native connection options.
   *
   * Any plugins provided will also be passed to any Worker, Client, or Bundler built from this connection.
   *
   * @experimental Plugins is an experimental feature; APIs may change without notice.
   */
  plugins?: NativeConnectionPlugin[];
}

// Compile to Native ///////////////////////////////////////////////////////////////////////////////

export function toNativeClientOptions(options: NativeConnectionOptions): native.ClientOptions {
  const address = normalizeGrpcEndpointAddress(options.address ?? 'localhost:7233', DEFAULT_TEMPORAL_GRPC_PORT);

  const tlsInput = normalizeTlsConfig(options.tls, options.apiKey);
  const tls: native.TlsOptions | null = tlsInput
    ? {
        domain: tlsInput.serverNameOverride ?? null,
        serverRootCaCert: tlsInput.serverRootCACertificate ? Buffer.from(tlsInput.serverRootCACertificate) : null,
        clientTlsOptions: tlsInput.clientCertPair
          ? {
              clientCert: tlsInput.clientCertPair.crt && Buffer.from(tlsInput.clientCertPair.crt),
              clientPrivateKey: tlsInput.clientCertPair.key && Buffer.from(tlsInput.clientCertPair.key),
            }
          : null,
        verificationServerNames: validateVerificationServerNames(tlsInput) ?? null,
      }
    : null;

  let httpConnectProxy: native.HttpConnectProxy | null = null;
  if (options.proxy?.targetHost) {
    const { targetHost: target } = options.proxy;
    const { hostname: host, port } = parseHttpConnectProxyAddress(target);
    const basicAuth = options.proxy.basicAuth
      ? {
          username: options.proxy.basicAuth.username,
          password: options.proxy.basicAuth.password,
        }
      : null;
    httpConnectProxy = {
      targetHost: joinProtoHostPort({ hostname: host, port }),
      basicAuth,
    };
  }

  const dnsLoadBalancingConfig: native.DnsLoadBalancingConfig | null = options.dnsLoadBalancingConfig
    ? {
        resolutionIntervalMillis: msToNumber(options.dnsLoadBalancingConfig.resolutionInterval),
      }
    : null;

  const grpcCompression: native.GrpcCompressionConfig = options.grpcCompression ?? { codec: 'gzip' };
  switch (grpcCompression.codec) {
    case 'gzip':
    case 'none':
      break;
    default:
      throw new TypeError(`Unsupported gRPC compression codec: ${(grpcCompression as { codec: string }).codec}`);
  }

  if (options?.apiKey && options.metadata?.['Authorization']) {
    throw new TypeError(
      'Both `apiKey` option and `Authorization` header were provided. Only one makes sense to use at a time.'
    );
  }

  let headers: Record<string, native.MetadataValue> | null = null;
  if (options.metadata) {
    headers = {};
    for (const [key, value] of Object.entries(options.metadata)) {
      if (typeof value === 'string') {
        headers[key] = { type: 'ascii', value };
      } else {
        headers[key] = { type: 'binary', value };
      }
    }
  }

  return {
    targetUrl: tls ? `https://${address}` : `http://${address}`,
    clientName: 'temporal-typescript',
    clientVersion: pkg.version,
    tls,
    httpConnectProxy,
    dnsLoadBalancingConfig,
    grpcCompression,
    keepAlive:
      options.keepAlive === false
        ? null
        : {
            interval: msToNumber(options.keepAlive?.interval ?? '30s'),
            timeout: msToNumber(options.keepAlive?.timeout ?? '15s'),
          },
    connectTimeout: msOptionalToNumber(options.connectTimeout) ?? null,
    headers,
    apiKey: options.apiKey ?? null,
    disableErrorCodeMetricTags: options.disableErrorCodeMetricTags ?? false,
    payloadsWarnSize: options.payloadLimits?.payloadsWarnSize ?? DEFAULT_PAYLOADS_WARN_SIZE,
    memoWarnSize: options.payloadLimits?.memoWarnSize ?? DEFAULT_MEMO_WARN_SIZE,
  };
}
