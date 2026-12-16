import type {
  AdminIdentityLinkPageSchema,
  AdminIdentityLinkQuerySchema,
  AdminIdentityLinkReviewSchema,
  AdminIdentityLinkSchema,
  AdminRiskBlocksSchema,
  AdminRiskCrossBorderSchema,
  AdminRiskDaysQuerySchema,
  AdminRiskDevicePageSchema,
  AdminRiskDeviceQuerySchema,
  AdminRiskIpPageSchema,
  AdminRiskIpQuerySchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { CaseActor } from '../../safety-cases';

// The ports of the A17 risk views (MOD-09-API-09b, P-0499; TRX-289). The actor is A14's case
// actor: the audit context, the admin and their scopes for the route's permission. Device ban
// and unban are approval requests made by the routes; their executors live in
// `infrastructure/device-executors.ts`.

export type RiskActor = CaseActor;

export type RiskDaysQuery = z.output<typeof AdminRiskDaysQuerySchema>;
export type IdentityLinkQuery = z.output<typeof AdminIdentityLinkQuerySchema>;
export type IdentityLinkReviewInput = z.output<typeof AdminIdentityLinkReviewSchema>;
export type DeviceQuery = z.output<typeof AdminRiskDeviceQuerySchema>;
export type IpQuery = z.output<typeof AdminRiskIpQuerySchema>;

export type CrossBorderView = z.input<typeof AdminRiskCrossBorderSchema>;
export type IdentityLinkView = z.input<typeof AdminIdentityLinkSchema>;
export type IdentityLinkPage = z.input<typeof AdminIdentityLinkPageSchema>;
export type BlocksView = z.input<typeof AdminRiskBlocksSchema>;
export type DevicePage = z.input<typeof AdminRiskDevicePageSchema>;
export type IpPage = z.input<typeof AdminRiskIpPageSchema>;

/** A reviewed link with the version its `ETag` carries: its `reviewed_at`. */
export interface VersionedLink {
  link: IdentityLinkView;
  version: string;
}

/** The A17 risk reads and the related-account review the routes call. */
export interface SafetyRisk {
  /** Counts only; message text never appears. */
  crossBorder(actor: RiskActor, query: RiskDaysQuery): Promise<CrossBorderView>;
  /** A member's related accounts; a member outside the admin's countries is 404. */
  identityLinks(actor: RiskActor, query: IdentityLinkQuery): Promise<IdentityLinkPage>;
  /** Review under `If-Match`: `expected` is the version the admin read. */
  reviewIdentityLink(
    actor: RiskActor,
    linkId: string,
    input: IdentityLinkReviewInput,
    expected: string,
  ): Promise<VersionedLink>;
  /** Counts only; who blocked whom is never listed. */
  blocks(actor: RiskActor, query: RiskDaysQuery): Promise<BlocksView>;
  devices(query: DeviceQuery): Promise<DevicePage>;
  ips(query: IpQuery): Promise<IpPage>;
}
