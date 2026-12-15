export interface ApiErrorDetail {
  readonly path?: string;
  readonly message: string;
}

export type ApiErrorDetails =
  | ReadonlyArray<ApiErrorDetail>
  | Record<string, unknown>;

export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: ApiErrorDetails;
  public readonly isOperational: boolean;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: ApiErrorDetails,
    isOperational = true,
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = isOperational;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  static badRequest(
    message: string,
    code = 'BAD_REQUEST',
    details?: ReadonlyArray<ApiErrorDetail>,
  ): ApiError {
    return new ApiError(400, code, message, details);
  }

  static unauthorized(
    message = 'Authentication required',
    code = 'UNAUTHORIZED',
  ): ApiError {
    return new ApiError(401, code, message);
  }

  static forbidden(
    message = 'You do not have permission to perform this action',
    code = 'FORBIDDEN',
  ): ApiError {
    return new ApiError(403, code, message);
  }

  static notFound(
    message = 'Requested resource was not found',
    code = 'NOT_FOUND',
  ): ApiError {
    return new ApiError(404, code, message);
  }

  static conflict(
    message: string,
    code = 'CONFLICT',
    details?: ReadonlyArray<ApiErrorDetail>,
  ): ApiError {
    return new ApiError(409, code, message, details);
  }

  static unprocessable(
    message = 'Validation failed',
    details?: ReadonlyArray<ApiErrorDetail>,
    code = 'VALIDATION_ERROR',
  ): ApiError {
    return new ApiError(422, code, message, details);
  }

  static tooManyRequests(
    message = 'Too many requests, please try again later',
    code = 'RATE_LIMIT_EXCEEDED',
  ): ApiError {
    return new ApiError(429, code, message);
  }

  static badGateway(
    message = 'Upstream service request failed',
    code = 'UPSTREAM_API_ERROR',
    details?: ApiErrorDetails,
  ): ApiError {
    return new ApiError(502, code, message, details);
  }

  static internal(
    message = 'Internal server error',
    code = 'INTERNAL_SERVER_ERROR',
  ): ApiError {
    return new ApiError(500, code, message, undefined, false);
  }
}

