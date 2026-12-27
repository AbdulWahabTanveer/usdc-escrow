import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Address, Hex } from 'viem';
import type { z } from 'zod';
import { Wallet } from '../auth/session.guard.js';
import { uuid } from '../schemas.js';
import { AgreementsService } from './agreements.service.js';
import * as requests from './requests.js';

@ApiTags('agreements')
@Controller('v1')
export class AgreementsController {
  constructor(private readonly agreements: AgreementsService) {}

  @Post('agreements')
  @ApiOperation({ summary: 'Draft an agreement. Nothing is on chain yet.' })
  draft(@Wallet() wallet: Address, @Body({ schema: requests.newAgreement }) body: requests.NewAgreement) {
    return this.agreements.draft(wallet, body);
  }

  @Get('agreements')
  @ApiOperation({ summary: 'Agreements the signed-in wallet is client, payee or arbiter of' })
  list(@Wallet() wallet: Address) {
    return this.agreements.list(wallet);
  }

  @Get('agreements/:id')
  view(@Wallet() wallet: Address, @Param('id', { schema: uuid }) id: string) {
    return this.agreements.view(wallet, id);
  }

  @Post('agreements/:id/permit')
  @HttpCode(200)
  @ApiOperation({ summary: 'EIP-2612 typed data the client signs to fund in one transaction' })
  permit(@Wallet() wallet: Address, @Param('id', { schema: uuid }) id: string) {
    return this.agreements.permit(wallet, id);
  }

  @Post('agreements/:id/transactions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Simulate an action and return the transaction for the wallet to sign' })
  transaction(
    @Wallet() wallet: Address,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: requests.action }) body: requests.Action,
  ) {
    return this.agreements.transaction(wallet, id, body);
  }

  @Post('agreements/:id/cancel-offer/typed-data')
  @HttpCode(200)
  @ApiOperation({ summary: 'EIP-712 typed data for offering to cancel with a given split' })
  cancelTypedData(
    @Wallet() wallet: Address,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: requests.cancelTerms }) body: z.output<typeof requests.cancelTerms>,
  ) {
    return this.agreements.cancelTypedData(wallet, id, body.payeeAmount);
  }

  @Post('agreements/:id/cancel-offer')
  @HttpCode(200)
  @ApiOperation({ summary: 'Store a signed cancellation for the other side to submit' })
  saveCancelOffer(
    @Wallet() wallet: Address,
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: requests.cancelOffer }) body: z.output<typeof requests.cancelOffer>,
  ) {
    return this.agreements.saveCancelOffer(
      wallet,
      id,
      body.payeeAmount,
      body.deadline,
      body.signature as Hex,
    );
  }

  @Get('balance')
  balance(@Wallet() wallet: Address) {
    return this.agreements.balance(wallet);
  }

  @Post('withdrawals')
  @HttpCode(200)
  @ApiOperation({ summary: 'Transaction that withdraws everything credited to the wallet' })
  withdrawal(@Wallet() wallet: Address) {
    return this.agreements.withdrawal(wallet);
  }
}
