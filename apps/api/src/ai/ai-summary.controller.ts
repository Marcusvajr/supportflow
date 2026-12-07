import { Controller, Inject, Param, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator';
import type { User } from '../users/user';
import { AiRateLimiter } from './ai-rate-limiter';
import { AiSummaryService } from './ai-summary.service';

@Controller('tickets')
export class AiSummaryController {
  constructor(
    @Inject(AiSummaryService) private readonly summaries: AiSummaryService,
    @Inject(AiRateLimiter) private readonly limiter: AiRateLimiter,
  ) {}

  @Post(':id/ai-summary')
  summarize(@CurrentUser() user: User, @Param('id') id: string) {
    this.limiter.consume(user.id);
    return this.summaries.summarize(id);
  }
}
