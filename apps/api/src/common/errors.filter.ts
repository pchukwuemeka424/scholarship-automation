import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';
import { InvalidTransitionError } from '../modules/applications/state-machine';
import { FetchBlockedError } from '../modules/funding/polite-fetch';
import { AgentApprovalRequired, AgentFatalError } from '../modules/orchestrator/agent-registry';

/** Maps domain errors to client errors; anything unknown stays a generic 500 without leaking internals. */
@Catch()
export class DomainErrorFilter extends BaseExceptionFilter {
  private readonly logger = new Logger('Errors');

  override catch(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof HttpException || host.getType() !== 'http') return super.catch(exception, host);
    const res = host.switchToHttp().getResponse<Response>();
    const map: [new (...args: any[]) => Error, number, string][] = [
      [AgentApprovalRequired, 409, 'APPROVAL_REQUIRED'],
      [InvalidTransitionError, 409, 'INVALID_TRANSITION'],
      [AgentFatalError, 422, 'AGENT_REJECTED'],
      [FetchBlockedError, 400, 'URL_BLOCKED'],
    ];
    for (const [cls, statusCode, code] of map) {
      if (exception instanceof cls) {
        return res.status(statusCode).json({ statusCode, code, message: exception.message, ...(exception instanceof AgentApprovalRequired ? { result: exception.result } : {}) });
      }
    }
    if ((exception as { name?: string })?.name === 'ValidationError') {
      return res.status(400).json({ statusCode: 400, code: 'VALIDATION_FAILED', message: (exception as Error).message });
    }
    this.logger.error((exception as Error)?.stack ?? String(exception));
    return res.status(500).json({ statusCode: 500, message: 'Internal server error' });
  }
}
