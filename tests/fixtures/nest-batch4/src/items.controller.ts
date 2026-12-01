import { Controller, Get, HttpCode, HttpStatus, UseGuards } from '@nestjs/common';

class OptionalJwtAuthGuard {}

@Controller('batch4')
export class Batch4Controller {
  @UseGuards(OptionalJwtAuthGuard)
  @Get('optional')
  getOptional() {
    return { ok: true };
  }

  @Get('redirect-see-other')
  @HttpCode(HttpStatus.SEE_OTHER)
  redirectSeeOther() {
    return;
  }

  @Get('redirect-found')
  @HttpCode(HttpStatus.FOUND)
  redirectFound() {
    return;
  }

  @Get('redirect-moved')
  @HttpCode(HttpStatus.MOVED_PERMANENTLY)
  redirectMoved() {
    return;
  }
}
