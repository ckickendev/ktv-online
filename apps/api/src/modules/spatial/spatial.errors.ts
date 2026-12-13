import { SpatialErrorCode } from '@ktv/contracts';

export interface SpatialErrorDetails {
  latestMemberVersion?: number;
  latestLastClientSeq?: number;
  latestSpatialVersion?: number;
  syncRequired?: boolean;
}

export class SpatialDomainError extends Error {
  public readonly code: SpatialErrorCode;
  public readonly statusCode: number;
  public readonly details?: SpatialErrorDetails;

  constructor(
    code: SpatialErrorCode,
    statusCode: number,
    message: string,
    details?: SpatialErrorDetails
  ) {
    super(message);
    this.name = 'SpatialDomainError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}
