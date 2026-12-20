import { Body, Controller, Delete, Get, Global, HttpCode, Module, Patch, Post, Query } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { z } from 'zod';
import { AuthUser, Ctx, CurrentUser, paginate, paginationSchema, RequestContext, ZodPipe } from '../../common/http';
import { PERMISSION_SCOPES } from '../../database/permissions.schemas';
import { PermissionGateway } from './permission-gateway.service';
import { PrivacyService } from './privacy.service';
import { ProfileService } from '../profile/profile.service';

const PermissionsPatch = z.object({
  scopes: z.partialRecord(z.enum(PERMISSION_SCOPES), z.boolean()).optional(),
  automation: z
    .object({
      backgroundDiscovery: z.boolean(),
      autoEligibility: z.boolean(),
      browserAutomation: z.boolean(),
      emailIntegration: z.boolean(),
    })
    .partial()
    .optional(),
});

const DeleteBody = z.object({ confirm: z.literal('DELETE MY ACCOUNT') });

@Controller('privacy')
export class PrivacyController {
  constructor(
    private readonly privacy: PrivacyService,
    private readonly moduleRef: ModuleRef,
  ) {}

  @Get('permissions')
  permissions(@CurrentUser() user: AuthUser) {
    return this.privacy.getPermissions(user.id);
  }

  @Patch('permissions')
  async update(@CurrentUser() user: AuthUser, @Body(new ZodPipe(PermissionsPatch)) body: z.infer<typeof PermissionsPatch>, @Ctx() ctx: RequestContext) {
    const result = await this.privacy.updatePermissions(user.id, body, ctx);
    if (body.scopes?.academic_qualifications === true || body.automation?.autoEligibility === true) {
      // Resolved lazily: ProfileModule depends on this (global) module.
      const profile = this.moduleRef.get(ProfileService, { strict: false });
      await profile.requestReassessment(user.id, 'permissions').catch(() => undefined);
    }
    return result;
  }

  @Post('revoke')
  @HttpCode(200)
  revoke(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    return this.privacy.revokeAll(user.id, ctx);
  }

  @Get('audit')
  async audit(@CurrentUser() user: AuthUser, @Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>) {
    const { skip, limit } = paginate(q.page, q.pageSize);
    const res = await this.privacy.auditTrail(user.id, skip, limit);
    return { ...res, page: q.page, pageSize: q.pageSize };
  }

  @Get('consents')
  consents(@CurrentUser() user: AuthUser) {
    return this.privacy.listConsents(user.id);
  }

  @Get('export')
  export(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    return this.privacy.exportData(user.id, ctx);
  }

  @Delete('account')
  deleteAccount(@CurrentUser() user: AuthUser, @Body(new ZodPipe(DeleteBody)) _b: unknown, @Ctx() ctx: RequestContext) {
    return this.privacy.deleteAccount(user.id, ctx);
  }
}

@Global()
@Module({
  controllers: [PrivacyController],
  providers: [PrivacyService, PermissionGateway],
  exports: [PrivacyService, PermissionGateway],
})
export class PrivacyModule {}
