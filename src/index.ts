/**
 * @perkos/service-x402
 * Unified x402 payment protocol verification and settlement service
 */

import type {
  X402VerifyRequest,
  X402SettleRequest,
  VerifyResponse,
  SettleResponse,
  PaymentPayload,
  PaymentRequirements,
  ExactPayload,
  DeferredPayload,
  Address,
} from "@perkos/types-x402";
import {
  SUPPORTED_NETWORKS,
  getChainIdFromNetwork,
  type SupportedNetwork,
} from "@perkos/util-chains";
import { ExactSchemeVerifier } from "@perkos/scheme-exact";
import { DeferredSchemeVerifier } from "@perkos/scheme-deferred";

// ============ Types ============

export interface X402ServiceConfig {
  /** Default network to use */
  defaultNetwork?: SupportedNetwork;
  /** RPC URL overrides by network */
  rpcUrls?: Partial<Record<SupportedNetwork, string>>;
  /** Enable deferred scheme */
  deferredEnabled?: boolean;
  /** Escrow addresses for deferred scheme by network */
  escrowAddresses?: Partial<Record<SupportedNetwork, Address>>;
  /** Token name overrides for exact scheme (by chainId) */
  tokenNames?: Record<number, string>;
  /** Token version overrides for exact scheme (by chainId) */
  tokenVersions?: Record<number, string>;
}

export interface SupportedResponse {
  kinds: Array<{
    scheme: "exact" | "deferred";
    network: SupportedNetwork;
  }>;
}

// ============ CAIP-2 Network Mapping ============

const CAIP2_TO_LEGACY: Record<string, SupportedNetwork> = {
  // Avalanche
  "eip155:43114": "avalanche",
  "eip155:43113": "avalanche-fuji",
  // Celo
  "eip155:42220": "celo",
  "eip155:11142220": "celo-sepolia",
  // Base
  "eip155:8453": "base",
  "eip155:84532": "base-sepolia",
  // Ethereum
  "eip155:1": "ethereum",
  "eip155:11155111": "sepolia",
  // Polygon
  "eip155:137": "polygon",
  "eip155:80002": "polygon-amoy",
  // Monad
  "eip155:10142": "monad",
  "eip155:10143": "monad-testnet",
  // Arbitrum
  "eip155:42161": "arbitrum",
  "eip155:421614": "arbitrum-sepolia",
  // Optimism
  "eip155:10": "optimism",
  "eip155:11155420": "optimism-sepolia",
};

const LEGACY_TO_CAIP2: Record<SupportedNetwork, string> = Object.fromEntries(
  Object.entries(CAIP2_TO_LEGACY).map(([k, v]) => [v, k])
) as Record<SupportedNetwork, string>;

// ============ X402Service Class ============

export class X402Service {
  private config: X402ServiceConfig;
  private exactSchemes: Map<SupportedNetwork, ExactSchemeVerifier> = new Map();
  private deferredSchemes: Map<SupportedNetwork, DeferredSchemeVerifier> = new Map();

  constructor(config: X402ServiceConfig = {}) {
    this.config = {
      defaultNetwork: "base-sepolia",
      deferredEnabled: false,
      ...config,
    };

    // Initialize exact scheme verifiers for all networks
    for (const network of SUPPORTED_NETWORKS) {
      const chainId = getChainIdFromNetwork(network);
      if (chainId) {
        this.exactSchemes.set(
          network,
          new ExactSchemeVerifier({
            network,
            rpcUrl: this.config.rpcUrls?.[network],
            tokenName: chainId ? this.config.tokenNames?.[chainId] : undefined,
            tokenVersion: chainId ? this.config.tokenVersions?.[chainId] : undefined,
          })
        );
      }
    }

    // Initialize deferred scheme verifiers for configured networks
    if (this.config.deferredEnabled && this.config.escrowAddresses) {
      for (const [network, escrowAddress] of Object.entries(this.config.escrowAddresses)) {
        if (escrowAddress && SUPPORTED_NETWORKS.includes(network as SupportedNetwork)) {
          try {
            this.deferredSchemes.set(
              network as SupportedNetwork,
              new DeferredSchemeVerifier({
                network: network as SupportedNetwork,
                escrowAddress,
                rpcUrl: this.config.rpcUrls?.[network as SupportedNetwork],
              })
            );
          } catch {
            // Skip networks that fail to initialize
          }
        }
      }
    }
  }

  /**
   * Convert CAIP-2 network format to legacy format
   */
  caip2ToLegacy(caip2: string): SupportedNetwork | null {
    return CAIP2_TO_LEGACY[caip2] || null;
  }

  /**
   * Convert legacy network format to CAIP-2 format
   */
  legacyToCaip2(network: SupportedNetwork): string | null {
    return LEGACY_TO_CAIP2[network] || null;
  }

  /**
   * Normalize network format (CAIP-2 or legacy) to legacy format
   */
  normalizeNetwork(network: string): SupportedNetwork | null {
    // If already in legacy format
    if (SUPPORTED_NETWORKS.includes(network as SupportedNetwork)) {
      return network as SupportedNetwork;
    }
    // If in CAIP-2 format, convert
    if (network.includes(":")) {
      return this.caip2ToLegacy(network);
    }
    return null;
  }

  /**
   * Verify payment payload
   */
  async verify(request: X402VerifyRequest): Promise<VerifyResponse> {
    const { paymentPayload, paymentRequirements } = request;

    // Validate x402 version
    const isV1 = request.x402Version === 1 && paymentPayload.x402Version === 1;
    const isV2 = request.x402Version === 2 && paymentPayload.x402Version === 2;

    if (!isV1 && !isV2) {
      return {
        isValid: false,
        invalidReason: `Unsupported x402 version. Expected 1 or 2, got ${request.x402Version} (payload: ${paymentPayload.x402Version})`,
        payer: null,
      };
    }

    // Normalize networks
    const normalizedPayloadNetwork = this.normalizeNetwork(paymentPayload.network);
    const normalizedRequirementsNetwork = this.normalizeNetwork(paymentRequirements.network);

    if (!normalizedPayloadNetwork) {
      return {
        isValid: false,
        invalidReason: `Unsupported network: ${paymentPayload.network}`,
        payer: null,
      };
    }

    if (!normalizedRequirementsNetwork) {
      return {
        isValid: false,
        invalidReason: `Unsupported network: ${paymentRequirements.network}`,
        payer: null,
      };
    }

    // Validate network consistency
    if (normalizedPayloadNetwork !== normalizedRequirementsNetwork) {
      return {
        isValid: false,
        invalidReason: `Network mismatch between payload (${paymentPayload.network}) and requirements (${paymentRequirements.network})`,
        payer: null,
      };
    }

    // Validate schemes match
    if (paymentPayload.scheme !== paymentRequirements.scheme) {
      return {
        isValid: false,
        invalidReason: "Scheme mismatch",
        payer: null,
      };
    }

    const network = normalizedPayloadNetwork;

    // Route to appropriate scheme
    if (paymentPayload.scheme === "exact") {
      const exactScheme = this.exactSchemes.get(network);
      if (!exactScheme) {
        return {
          isValid: false,
          invalidReason: `Exact scheme not initialized for network: ${network}`,
          payer: null,
        };
      }
      return exactScheme.verify(
        paymentPayload.payload as ExactPayload,
        paymentRequirements
      );
    } else if (paymentPayload.scheme === "deferred") {
      const deferredScheme = this.deferredSchemes.get(network);
      if (!deferredScheme) {
        return {
          isValid: false,
          invalidReason: `Deferred scheme not enabled for network: ${network}`,
          payer: null,
        };
      }
      return deferredScheme.verify(
        paymentPayload.payload as DeferredPayload,
        paymentRequirements
      );
    } else {
      return {
        isValid: false,
        invalidReason: `Unsupported scheme: ${paymentPayload.scheme}`,
        payer: null,
      };
    }
  }

  /**
   * Verify payment without full request wrapper
   */
  async verifyPayload(
    payload: PaymentPayload,
    requirements: PaymentRequirements
  ): Promise<VerifyResponse> {
    return this.verify({
      x402Version: payload.x402Version,
      paymentPayload: payload,
      paymentRequirements: requirements,
    });
  }

  /**
   * Get supported schemes and networks
   */
  getSupported(): SupportedResponse {
    const kinds: SupportedResponse["kinds"] = [];

    // Add exact scheme for all initialized networks
    for (const network of this.exactSchemes.keys()) {
      kinds.push({ scheme: "exact", network });
    }

    // Add deferred scheme for all initialized networks
    for (const network of this.deferredSchemes.keys()) {
      kinds.push({ scheme: "deferred", network });
    }

    return { kinds };
  }

  /**
   * Check if a network is supported
   */
  isNetworkSupported(network: string): boolean {
    const normalized = this.normalizeNetwork(network);
    return normalized !== null && this.exactSchemes.has(normalized);
  }

  /**
   * Check if deferred scheme is enabled for a network
   */
  isDeferredEnabled(network: string): boolean {
    const normalized = this.normalizeNetwork(network);
    return normalized !== null && this.deferredSchemes.has(normalized);
  }

  /**
   * Get exact scheme verifier for network
   */
  getExactScheme(network: SupportedNetwork): ExactSchemeVerifier | undefined {
    return this.exactSchemes.get(network);
  }

  /**
   * Get deferred scheme verifier for network
   */
  getDeferredScheme(network: SupportedNetwork): DeferredSchemeVerifier | undefined {
    return this.deferredSchemes.get(network);
  }

  /**
   * Get default network
   */
  getDefaultNetwork(): SupportedNetwork {
    return this.config.defaultNetwork || "base-sepolia";
  }
}

// ============ Factory Functions ============

/**
 * Create a new X402 service instance
 */
export function createX402Service(config?: X402ServiceConfig): X402Service {
  return new X402Service(config);
}

/**
 * Create a minimal X402 service for verification only (no deferred scheme)
 */
export function createVerificationService(
  networks?: SupportedNetwork[],
  rpcUrls?: Partial<Record<SupportedNetwork, string>>
): X402Service {
  return new X402Service({
    deferredEnabled: false,
    rpcUrls,
  });
}

// Re-export types and utilities
export {
  SUPPORTED_NETWORKS,
  getChainIdFromNetwork,
  type SupportedNetwork,
} from "@perkos/util-chains";

export {
  ExactSchemeVerifier,
  parseSignature as parseExactSignature,
  createEIP712Domain as createExactEIP712Domain,
  generateNonce,
} from "@perkos/scheme-exact";

export {
  DeferredSchemeVerifier,
  parseSignature as parseDeferredSignature,
  createEIP712Domain as createDeferredEIP712Domain,
  generateVoucherId,
  createVoucherMessage,
  createVoucherTuple,
} from "@perkos/scheme-deferred";

export type {
  X402VerifyRequest,
  X402SettleRequest,
  VerifyResponse,
  SettleResponse,
  PaymentPayload,
  PaymentRequirements,
  ExactPayload,
  DeferredPayload,
  Voucher,
  Address,
  Hex,
} from "@perkos/types-x402";
