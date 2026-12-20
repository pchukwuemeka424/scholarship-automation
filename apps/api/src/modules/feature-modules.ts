import type { Type } from '@nestjs/common';
import { ApplicationsModule } from './applications/applications.module';
import { CommunicationModule } from './communication/communication.module';
import { CompetitivenessModule } from './competitiveness/competitiveness.module';
import { FundingModule } from './funding/funding.module';
import { GapsModule } from './gaps/gaps.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OrchestratorModule } from './orchestrator/orchestrator.module';
import { OutcomesModule } from './outcomes/outcomes.module';
import { ProfileModule } from './profile/profile.module';
import { ResearchModule } from './research/research.module';
import { SchedulerModule } from './scheduler/scheduler.service';
import { StrategyModule } from './strategy/strategy.module';

export const FEATURE_MODULES: Type[] = [OrchestratorModule, NotificationsModule, ProfileModule, FundingModule, GapsModule, ResearchModule, StrategyModule, ApplicationsModule, OutcomesModule, CommunicationModule, MonitoringModule, CompetitivenessModule, SchedulerModule];
