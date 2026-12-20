import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, Query, Res, UploadedFile, UseInterceptors, NotFoundException, ForbiddenException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { Db } from '../../database/database.service';
import { AuthUser, Ctx, CurrentUser, ObjectIdPipe, oid, RequestContext, ZodPipe } from '../../common/http';
import { AuditService } from '../audit/audit.service';
import { StorageService } from '../storage/storage.service';
import { CvService } from '../cv/cv.service';
import { PROFILE_SECTIONS, ProfileSection } from '../cv/sections';
import { ConfirmBody, ProfilePatch, ProfileService } from './profile.service';

const SectionParam = z.enum(PROFILE_SECTIONS);
const AnswerBody = z.object({ key: z.string().max(100), answer: z.union([z.string().max(2000), z.array(z.string().max(200)).max(20)]).nullable() });
const RetentionBody = z.object({ cvRetentionDays: z.number().int().min(1).max(3650) });

@Controller('cv')
export class CvController {
  constructor(
    private readonly cv: CvService,
    private readonly profile: ProfileService,
    private readonly storage: StorageService,
    private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  @Post('upload')
  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: env().CV_MAX_BYTES, files: 1, fields: 5 },
    }),
  )
  upload(@CurrentUser() user: AuthUser, @UploadedFile() file: Express.Multer.File, @Ctx() ctx: RequestContext) {
    return this.cv.upload(user.id, file, ctx);
  }

  @Get('status')
  status(@CurrentUser() user: AuthUser) {
    return this.cv.latestJob(user.id);
  }

  @Get('extracted-profile')
  extracted(@CurrentUser() user: AuthUser) {
    return this.cv.extractedProfile(user.id);
  }

  @Post('confirm')
  @HttpCode(200)
  confirm(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ConfirmBody)) body: z.infer<typeof ConfirmBody>, @Ctx() ctx: RequestContext) {
    return this.profile.confirm(user.id, body, ctx);
  }

  @Delete()
  remove(@CurrentUser() user: AuthUser, @Ctx() ctx: RequestContext) {
    return this.cv.deleteCv(user.id, ctx);
  }

  @Patch('retention')
  async retention(@CurrentUser() user: AuthUser, @Body(new ZodPipe(RetentionBody)) body: z.infer<typeof RetentionBody>, @Ctx() ctx: RequestContext) {
    await this.db.users.updateOne({ _id: oid(user.id) }, { $set: { 'dataRetention.cvRetentionDays': body.cvRetentionDays } });
    const docs = await this.db.cvDocuments.find({ userId: oid(user.id), deletedAt: null });
    for (const d of docs) {
      d.set({ retainUntil: new Date((d as unknown as { createdAt: Date }).createdAt.getTime() + body.cvRetentionDays * 86_400_000) });
      await d.save();
    }
    await this.audit.log({ userId: user.id, actor: 'user', action: 'cv.retention_updated', metadata: body, ctx });
    return { cvRetentionDays: body.cvRetentionDays };
  }

  @Get('download-url')
  async downloadUrl(@CurrentUser() user: AuthUser) {
    const doc = await this.db.cvDocuments.findOne({ userId: oid(user.id), isCurrent: true, deletedAt: null }).lean();
    if (!doc) throw new NotFoundException('No stored CV');
    const token = this.storage.createDownloadToken(user.id, doc.storageKey, 300);
    return { url: `/api/v1/cv/download?token=${encodeURIComponent(token)}`, expiresInSeconds: 300 };
  }

  @Get('download')
  async download(@CurrentUser() user: AuthUser, @Query('token') token: string, @Res() res: Response, @Ctx() ctx: RequestContext) {
    const key = token ? this.storage.verifyDownloadToken(token, user.id) : null;
    if (!key) throw new ForbiddenException('Download link is invalid or has expired');
    const doc = await this.db.cvDocuments.findOne({ userId: oid(user.id), storageKey: key, deletedAt: null }).lean();
    if (!doc) throw new NotFoundException('CV not found');
    const data = await this.storage.get(doc.storageKey, doc.storageDriver);
    await this.audit.log({ userId: user.id, actor: 'user', action: 'cv.downloaded', resourceId: String(doc._id), ctx });
    res.setHeader('Content-Type', doc.mimeType!);
    res.setHeader('Content-Disposition', `attachment; filename="${(doc.originalFilename ?? 'cv').replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(data);
  }
}

@Controller('profile')
export class ProfileController {
  constructor(private readonly profile: ProfileService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.profile.getProfile(user.id);
  }

  @Patch()
  patch(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ProfilePatch)) body: z.infer<typeof ProfilePatch>, @Ctx() ctx: RequestContext) {
    return this.profile.patchProfile(user.id, body, ctx);
  }

  @Get('completeness')
  completeness(@CurrentUser() user: AuthUser) {
    return this.profile.completeness(user.id);
  }

  @Get('next-question')
  nextQuestion(@CurrentUser() user: AuthUser) {
    return this.profile.nextQuestion(user.id);
  }

  @Post('answer')
  @HttpCode(200)
  answer(@CurrentUser() user: AuthUser, @Body(new ZodPipe(AnswerBody)) body: z.infer<typeof AnswerBody>, @Ctx() ctx: RequestContext) {
    return this.profile.answer(user.id, body.key, body.answer, ctx);
  }

  @Post('records/:section')
  add(@CurrentUser() user: AuthUser, @Param('section', new ZodPipe(SectionParam)) section: ProfileSection, @Body() body: Record<string, unknown>, @Ctx() ctx: RequestContext) {
    return this.profile.addRecord(user.id, section, body ?? {}, ctx);
  }

  @Patch('records/:section/:id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('section', new ZodPipe(SectionParam)) section: ProfileSection,
    @Param('id', ObjectIdPipe) id: string,
    @Body() body: Record<string, unknown>,
    @Ctx() ctx: RequestContext,
  ) {
    return this.profile.updateRecord(user.id, section, id, body ?? {}, ctx);
  }

  @Delete('records/:section/:id')
  remove(@CurrentUser() user: AuthUser, @Param('section', new ZodPipe(SectionParam)) section: ProfileSection, @Param('id', ObjectIdPipe) id: string, @Ctx() ctx: RequestContext) {
    return this.profile.deleteRecord(user.id, section, id, ctx);
  }
}

@Module({
  controllers: [CvController, ProfileController],
  providers: [CvService, ProfileService],
  exports: [CvService, ProfileService],
})
export class ProfileModule {}
