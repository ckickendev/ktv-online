import { SpatialErrorCode } from '@ktv/contracts';

export class SpatialDomainError extends Error {
  public readonly code: SpatialErrorCode;
  public readonly statusCode: number;

  constructor(code: SpatialErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = 'SpatialDomainError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
