import { Global, Injectable, Module, OnModuleInit, Logger } from '@nestjs/common';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { Connection, Model, Schema } from 'mongoose';
import { AcademicProfileSchema, SessionSchema, UserSchema } from './identity.schemas';
import {
  AwardSchema,
  CertificationSchema,
  CvDocumentSchema,
  CvProcessingJobSchema,
  EducationSchema,
  EmploymentSchema,
  LeadershipSchema,
  PublicationSchema,
  ResearchExperienceSchema,
  ResearchInterestSchema,
  SkillSchema,
  VolunteeringSchema,
} from './profile.schemas';
import { AiPermissionSchema, AuditLogSchema, ConsentRecordSchema } from './permissions.schemas';
import {
  EligibilityRuleSchema,
  FundingOpportunitySchema,
  FundingOrganisationSchema,
  FundingSourceSchema,
  OpportunityVerificationSchema,
  OpportunityVersionSchema,
} from './funding.schemas';
import {
  CvGapReportSchema,
  CvImprovementSchema,
  EligibilityAssessmentSchema,
  FundingStrategySchema,
  OpportunityMatchSchema,
  ResearchMatchSchema,
  CompetitivenessReportSchema,
} from './matching.schemas';
import {
  ApplicationAnswerSchema,
  ApplicationDocumentSchema,
  ApplicationEventSchema,
  ApplicationSchema,
  ApplicationVersionSchema,
  SubmissionRecordSchema,
} from './applications.schemas';
import {
  AgentRunSchema,
  AgentTaskSchema,
  NotificationSchema,
  ScheduledJobSchema,
  WorkflowExecutionSchema,
} from './automation.schemas';
import {
  ApplicationDecisionSchema,
  EmailRecordSchema,
  FollowupSchema,
  FundingAwardSchema,
  FundingRenewalSchema,
} from './outcomes.schemas';

export const MODEL_DEFS = {
  users: ['User', UserSchema],
  sessions: ['Session', SessionSchema],
  academicProfiles: ['AcademicProfile', AcademicProfileSchema],
  education: ['Education', EducationSchema],
  employment: ['Employment', EmploymentSchema],
  researchExperience: ['ResearchExperience', ResearchExperienceSchema],
  publications: ['Publication', PublicationSchema],
  certifications: ['Certification', CertificationSchema],
  awards: ['Award', AwardSchema],
  skills: ['Skill', SkillSchema],
  leadership: ['Leadership', LeadershipSchema],
  volunteering: ['Volunteering', VolunteeringSchema],
  researchInterests: ['ResearchInterest', ResearchInterestSchema],
  cvDocuments: ['CvDocument', CvDocumentSchema],
  cvJobs: ['CvProcessingJob', CvProcessingJobSchema],
  aiPermissions: ['AiPermission', AiPermissionSchema],
  consents: ['ConsentRecord', ConsentRecordSchema],
  auditLogs: ['AuditLog', AuditLogSchema],
  fundingSources: ['FundingSource', FundingSourceSchema],
  fundingOrganisations: ['FundingOrganisation', FundingOrganisationSchema],
  opportunities: ['FundingOpportunity', FundingOpportunitySchema],
  opportunityVersions: ['OpportunityVersion', OpportunityVersionSchema],
  eligibilityRules: ['EligibilityRule', EligibilityRuleSchema],
  verifications: ['OpportunityVerification', OpportunityVerificationSchema],
  assessments: ['EligibilityAssessment', EligibilityAssessmentSchema],
  matches: ['OpportunityMatch', OpportunityMatchSchema],
  gapReports: ['CvGapReport', CvGapReportSchema],
  cvImprovements: ['CvImprovement', CvImprovementSchema],
  strategies: ['FundingStrategy', FundingStrategySchema],
  researchMatches: ['ResearchMatch', ResearchMatchSchema],
  competitivenessReports: ['CompetitivenessReport', CompetitivenessReportSchema],
  applications: ['Application', ApplicationSchema],
  applicationAnswers: ['ApplicationAnswer', ApplicationAnswerSchema],
  applicationVersions: ['ApplicationVersion', ApplicationVersionSchema],
  applicationDocuments: ['ApplicationDocument', ApplicationDocumentSchema],
  submissions: ['SubmissionRecord', SubmissionRecordSchema],
  applicationEvents: ['ApplicationEvent', ApplicationEventSchema],
  agentRuns: ['AgentRun', AgentRunSchema],
  agentTasks: ['AgentTask', AgentTaskSchema],
  workflows: ['WorkflowExecution', WorkflowExecutionSchema],
  scheduledJobs: ['ScheduledJob', ScheduledJobSchema],
  notifications: ['Notification', NotificationSchema],
  emails: ['EmailRecord', EmailRecordSchema],
  followups: ['Followup', FollowupSchema],
  decisions: ['ApplicationDecision', ApplicationDecisionSchema],
  fundingAwards: ['FundingAward', FundingAwardSchema],
  renewals: ['FundingRenewal', FundingRenewalSchema],
} as const satisfies Record<string, readonly [string, Schema]>;

type Defs = typeof MODEL_DEFS;
// Schemas enforce shape at runtime; models are loosely typed to keep query code readable.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DbModels = { [K in keyof Defs]: Model<any> };

@Injectable()
export class Db implements OnModuleInit {
  private readonly logger = new Logger('Db');
  constructor(@InjectConnection() readonly connection: Connection) {
    for (const [key, [name]] of Object.entries(MODEL_DEFS)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this as unknown as Record<string, unknown>)[key] = connection.model(name);
    }
  }

  async onModuleInit() {
    if (process.env.SKIP_INDEX_SYNC === 'true') return;
    await Promise.all(
      Object.values(MODEL_DEFS).map(([name]) =>
        this.connection
          .model(name)
          .createIndexes()
          .catch((e: Error) => this.logger.warn(`Index sync failed for ${name}: ${e.message}`)),
      ),
    );
  }
}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Db extends DbModels {}

@Global()
@Module({
  imports: [MongooseModule.forFeature(Object.values(MODEL_DEFS).map(([name, schema]) => ({ name, schema })))],
  providers: [Db],
  exports: [Db],
})
export class DatabaseModule {}
