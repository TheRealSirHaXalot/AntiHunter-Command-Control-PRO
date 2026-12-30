import { ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CommandLog, CommandStatus, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Observable, Subject } from 'rxjs';

import { finalStatus, resolveAck } from './ack-map';
import {
  buildCommandPayload,
  checkCommandPolicy,
  parseCommandLine,
  redactCommandParams,
} from './command-builder';
import { PrismaService } from '../prisma/prisma.service';
import { SerialService } from '../serial/serial.service';
import { SerialCommandAck, SerialCommandResult } from '../serial/serial.types';
import { TriangulationSessionService } from '../triangulation/triangulation-session.service';
import { SendCommandDto } from './dto/send-command.dto';

const SENTINEL_ACK_TYPES = new Set([
  'SENTINEL_ON_ACK',
  'SENTINEL_OFF_ACK',
  'SENTINEL_MODE_ACK',
  'SENTINEL_BOOT_ACK',
]);

export interface CommandState {
  id: string;
  siteId?: string | null;
  originSiteId?: string | null;
  target: string;
  name: string;
  params: string[];
  status: CommandStatus;
  userId?: string | null;
  createdAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  ackKind?: string | null;
  ackStatus?: string | null;
  ackNode?: string | null;
  resultText?: string | null;
  errorText?: string | null;
  requestIp?: string | null;
  userAgent?: string | null;
  clientFingerprint?: string | null;
}

export interface RemoteCommandRequest {
  id: string;
  siteId: string;
  originSiteId: string;
  target: string;
  name: string;
  params: string[];
  line: string;
  userId?: string | null;
}

export interface ExternalCommandEventInput {
  id: string;
  siteId: string;
  originSiteId?: string | null;
  target: string;
  name: string;
  params: string[];
  status: string;
  userId?: string | null;
  ackKind?: string | null;
  ackStatus?: string | null;
  ackNode?: string | null;
  resultText?: string | null;
  errorText?: string | null;
  createdAt?: string | Date;
  startedAt?: string | Date | null;
  finishedAt?: string | Date | null;
}

export interface CommandInvocationMeta {
  role?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  fingerprint?: string | null;
}

@Injectable()
export class CommandsService {
  private readonly logger = new Logger(CommandsService.name);
  private readonly updates$ = new Subject<CommandState>();
  private readonly remoteRequests$ = new Subject<RemoteCommandRequest>();
  private readonly localSiteId: string;
  private readonly allowForever: boolean;
  private readonly allowEraseForce: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly serialService: SerialService,
    private readonly triangulationSessionService: TriangulationSessionService,
    configService: ConfigService,
  ) {
    this.localSiteId = configService.get<string>('site.id', 'default');
    this.allowForever = configService.get<boolean>('commands.allowForever', true);
    this.allowEraseForce = configService.get<boolean>('commands.allowEraseForce', false);
  }

  private assertCommandAllowed(
    built: { name: string; target: string; params: string[] },
    role?: string | null,
  ): void {
    const denied = checkCommandPolicy({
      ...built,
      role,
      allowForever: this.allowForever,
      allowEraseForce: this.allowEraseForce,
    });
    if (denied) {
      throw new ForbiddenException(denied);
    }
  }

  getUpdatesStream(): Observable<CommandState> {
    return this.updates$.asObservable();
  }

  getRemoteRequestsStream(): Observable<RemoteCommandRequest> {
    return this.remoteRequests$.asObservable();
  }

  async sendCommand(
    dto: SendCommandDto,
    userId?: string,
    meta?: CommandInvocationMeta,
  ): Promise<CommandState> {
    const commandId = randomUUID();
    const targetSiteId =
      dto.siteId && dto.siteId.trim().length > 0 ? dto.siteId.trim() : this.localSiteId;
    const built = buildCommandPayload({
      target: dto.target,
      name: dto.name,
      params: dto.params,
    });
    this.assertCommandAllowed(built, meta?.role ?? null);

    await this.ensureSiteRecord(this.localSiteId);
    await this.ensureSiteRecord(targetSiteId);

    const command = await this.prisma.commandLog.create({
      data: {
        id: commandId,
        siteId: targetSiteId,
        originSiteId: this.localSiteId,
        userId,
        target: built.target,
        name: built.name,
        params: redactCommandParams(built.name, built.params),
        status: 'PENDING',
        requestIp: meta?.ip ?? null,
        userAgent: meta?.userAgent ?? null,
        clientFingerprint: meta?.fingerprint ?? null,
      },
    });

    this.emitUpdate(command);

    if (targetSiteId !== this.localSiteId) {
      this.remoteRequests$.next({
        id: commandId,
        siteId: targetSiteId,
        originSiteId: this.localSiteId,
        target: built.target,
        name: built.name,
        params: built.params,
        line: built.line,
        userId,
      });
      return this.mapCommand(command);
    }

    try {
      await this.serialService.queueCommand({
        id: commandId,
        target: built.target,
        name: built.name,
        params: built.params,
        line: built.line,
        userId,
      });

      const updated = await this.markSent(commandId);

      this.emitUpdate(updated);
      return this.mapCommand(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = await this.prisma.commandLog.update({
        where: { id: commandId },
        data: {
          status: 'ERROR',
          errorText: message,
          finishedAt: new Date(),
        },
      });
      this.emitUpdate(failed);
      throw error;
    }
  }

  private async markSent(id: string): Promise<CommandLog> {
    const startedAt = new Date();
    await this.prisma.commandLog.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: 'SENT' },
    });
    return this.prisma.commandLog.update({ where: { id }, data: { startedAt } });
  }

  async findById(id: string): Promise<CommandState> {
    const command = await this.prisma.commandLog.findUnique({ where: { id } });
    if (!command) {
      throw new NotFoundException(`Command ${id} not found`);
    }
    return this.mapCommand(command);
  }

  async handleAck(ack: SerialCommandAck): Promise<void> {
    const commandName = resolveAck(ack.ackType, ack.status);
    if (!commandName) {
      return;
    }

    const command = await this.findLatestMatchingCommand(commandName, ack.nodeId);
    if (!command) {
      return;
    }

    const status = SENTINEL_ACK_TYPES.has(ack.ackType)
      ? /^FAIL/i.test(ack.status)
        ? 'ERROR'
        : 'OK'
      : (finalStatus(ack.ackType, ack.status, command.target) ??
        (command.status === 'PENDING' ? 'SENT' : command.status));
    const finishedAt =
      status === 'OK' || status === 'ERROR' ? new Date() : (command.finishedAt ?? undefined);

    const updated = await this.prisma.commandLog.update({
      where: { id: command.id },
      data: {
        ackKind: ack.ackType,
        ackStatus: ack.status,
        ackNode: ack.nodeId,
        status,
        finishedAt,
        errorText: status === 'ERROR' ? ack.raw : command.errorText,
      },
    });

    this.emitUpdate(updated);

    if (ack.ackType === 'TRIANGULATE_ACK' && status === 'OK') {
      const params = Array.isArray(command.params) ? (command.params as string[]) : [];
      const mac = params[0];
      const durationStr = params[1];
      const duration = parseInt(durationStr, 10);

      if (mac && !isNaN(duration) && command.siteId) {
        this.triangulationSessionService.startSession(mac, duration, command.siteId, command.id);
      }
    }

    if (ack.ackType === 'TRIANGULATE_STOP_ACK') {
      const params = Array.isArray(command.params) ? (command.params as string[]) : [];
      const mac = params[0];

      if (mac && command.siteId) {
        this.triangulationSessionService.stopSession(mac, command.siteId);
      }
    }
  }

  async handleResult(result: SerialCommandResult): Promise<void> {
    const command = await this.findLatestMatchingCommand(result.command, result.nodeId);
    if (!command) {
      return;
    }

    const updated = await this.prisma.commandLog.update({
      where: { id: command.id },
      data: {
        resultText: result.payload,
        status: 'OK',
        finishedAt: new Date(),
      },
    });

    this.emitUpdate(updated);
  }

  private emitUpdate(command: CommandLog): void {
    this.updates$.next(this.mapCommand(command));
  }

  async syncExternalCommand(event: ExternalCommandEventInput): Promise<CommandState> {
    const siteId =
      event.siteId && event.siteId.trim().length > 0 ? event.siteId.trim() : this.localSiteId;
    const status = this.normalizeStatus(event.status);

    const createdAt = event.createdAt ? new Date(event.createdAt) : new Date();
    const startedAt = event.startedAt ? new Date(event.startedAt) : null;
    const finishedAt = event.finishedAt ? new Date(event.finishedAt) : null;
    const originSiteId =
      event.originSiteId && event.originSiteId.trim().length > 0
        ? event.originSiteId.trim()
        : siteId;

    await this.ensureSiteRecord(originSiteId);
    if (siteId !== originSiteId) {
      await this.ensureSiteRecord(siteId);
    }

    const resolvedUserId = await this.resolveUserId(event.userId);

    const updateData: Prisma.CommandLogUncheckedUpdateInput = {
      siteId,
      originSiteId,
      target: event.target,
      name: event.name,
      params: redactCommandParams(event.name, event.params),
      status,
      createdAt,
    };

    if (typeof resolvedUserId !== 'undefined') {
      updateData.userId = resolvedUserId;
    }
    if (typeof event.ackKind !== 'undefined') {
      updateData.ackKind = event.ackKind;
    }
    if (typeof event.ackStatus !== 'undefined') {
      updateData.ackStatus = event.ackStatus;
    }
    if (typeof event.ackNode !== 'undefined') {
      updateData.ackNode = event.ackNode;
    }
    if (typeof event.resultText !== 'undefined') {
      updateData.resultText = event.resultText;
    }
    if (typeof event.errorText !== 'undefined') {
      updateData.errorText = event.errorText;
    }
    if (startedAt) {
      updateData.startedAt = startedAt;
    }
    if (finishedAt) {
      updateData.finishedAt = finishedAt;
    }

    let record: CommandLog;
    const existing = await this.prisma.commandLog.findUnique({ where: { id: event.id } });

    if (existing) {
      record = await this.prisma.commandLog.update({
        where: { id: event.id },
        data: updateData,
      });
    } else {
      const createData = this.buildCreateDataFromEvent(
        event,
        siteId,
        originSiteId,
        status,
        createdAt,
        startedAt,
        finishedAt,
        resolvedUserId,
      );
      record = await this.prisma.commandLog.create({
        data: createData,
      });
    }

    this.emitUpdate(record);
    return this.mapCommand(record);
  }

  async executeRemoteRequest(request: RemoteCommandRequest): Promise<CommandState> {
    await this.ensureSiteRecord(request.originSiteId);

    const resolvedUserId = await this.resolveUserId(request.userId);

    const existing = await this.prisma.commandLog.findUnique({ where: { id: request.id } });
    let command = existing;

    if (!command) {
      command = await this.prisma.commandLog.create({
        data: {
          id: request.id,
          siteId: this.localSiteId,
          originSiteId: request.originSiteId,
          target: request.target,
          name: request.name,
          params: redactCommandParams(request.name, request.params),
          status: 'PENDING',
          ...(typeof resolvedUserId !== 'undefined' ? { userId: resolvedUserId } : {}),
        },
      });
    }

    if (command.status !== 'PENDING') {
      return this.mapCommand(command);
    }

    const fromLine = parseCommandLine(request.line);
    const remoteRole = await this.resolveRemoteRole(resolvedUserId);
    const denied = [
      { name: request.name, target: request.target, params: request.params },
      fromLine,
    ]
      .map((candidate) =>
        candidate
          ? checkCommandPolicy({
              ...candidate,
              role: remoteRole,
              allowForever: this.allowForever,
              allowEraseForce: this.allowEraseForce,
            })
          : null,
      )
      .find((message) => message !== null);
    if (denied) {
      const refused = await this.prisma.commandLog.update({
        where: { id: request.id },
        data: { status: 'ERROR', errorText: denied, finishedAt: new Date() },
      });
      this.emitUpdate(refused);
      return this.mapCommand(refused);
    }

    try {
      await this.serialService.queueCommand({
        id: request.id,
        target: request.target,
        name: request.name,
        params: request.params,
        line: request.line,
        userId: resolvedUserId ?? undefined,
      });

      const updated = await this.markSent(request.id);

      this.emitUpdate(updated);
      return this.mapCommand(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = await this.prisma.commandLog.update({
        where: { id: request.id },
        data: {
          status: 'ERROR',
          errorText: message,
          finishedAt: new Date(),
        },
      });
      this.emitUpdate(failed);
      throw error;
    }
  }

  private buildCreateDataFromEvent(
    event: ExternalCommandEventInput,
    siteId: string,
    originSiteId: string,
    status: CommandStatus,
    createdAt: Date,
    startedAt: Date | null,
    finishedAt: Date | null,
    userId?: string,
  ): Prisma.CommandLogUncheckedCreateInput {
    const data: Prisma.CommandLogUncheckedCreateInput = {
      id: event.id,
      siteId,
      originSiteId,
      target: event.target,
      name: event.name,
      params: redactCommandParams(event.name, event.params),
      status,
      createdAt,
    };

    if (typeof userId !== 'undefined') {
      data.userId = userId;
    }
    if (typeof event.ackKind !== 'undefined') {
      data.ackKind = event.ackKind;
    }
    if (typeof event.ackStatus !== 'undefined') {
      data.ackStatus = event.ackStatus;
    }
    if (typeof event.ackNode !== 'undefined') {
      data.ackNode = event.ackNode;
    }
    if (typeof event.resultText !== 'undefined') {
      data.resultText = event.resultText;
    }
    if (typeof event.errorText !== 'undefined') {
      data.errorText = event.errorText;
    }
    if (startedAt) {
      data.startedAt = startedAt;
    }
    if (finishedAt) {
      data.finishedAt = finishedAt;
    }

    return data;
  }

  private mapCommand(command: CommandLog): CommandState {
    return {
      id: command.id,
      siteId: command.siteId ?? undefined,
      originSiteId: command.originSiteId ?? undefined,
      target: command.target,
      name: command.name,
      params: Array.isArray(command.params) ? (command.params as string[]) : [],
      status: command.status,
      userId: command.userId,
      createdAt: command.createdAt,
      startedAt: command.startedAt ?? undefined,
      finishedAt: command.finishedAt ?? undefined,
      ackKind: command.ackKind ?? undefined,
      ackStatus: command.ackStatus ?? undefined,
      ackNode: command.ackNode ?? undefined,
      resultText: command.resultText ?? undefined,
      errorText: command.errorText ?? undefined,
      requestIp: command.requestIp ?? undefined,
      userAgent: command.userAgent ?? undefined,
      clientFingerprint: command.clientFingerprint ?? undefined,
    };
  }

  private async findLatestMatchingCommand(
    names: string | string[],
    nodeId?: string,
  ): Promise<CommandLog | null> {
    const name = Array.isArray(names) ? { in: names } : names;
    const targets: string[] = [];
    if (nodeId) {
      targets.push(`@${nodeId}`);
      if (nodeId.startsWith('NODE_')) {
        targets.push(`@${nodeId.replace(/^NODE_/, '')}`);
      }
    }

    return this.prisma.commandLog.findFirst({
      where: {
        name: Array.isArray(name) ? { in: name } : name,
        status: { in: ['PENDING', 'SENT'] },
        OR:
          nodeId && targets.length > 0
            ? [...targets.map((target) => ({ target })), { target: '@ALL' }]
            : undefined,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  private normalizeStatus(status: string): CommandStatus {
    const normalized = status?.toUpperCase();
    if (
      normalized === 'PENDING' ||
      normalized === 'SENT' ||
      normalized === 'OK' ||
      normalized === 'ERROR'
    ) {
      return normalized as CommandStatus;
    }
    return 'PENDING';
  }

  private async resolveRemoteRole(userId?: string): Promise<string> {
    if (!userId) {
      return 'REMOTE';
    }
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true },
      });
      return user?.role ?? 'REMOTE';
    } catch (error) {
      this.logger.warn(
        `Failed to resolve role for remote user ${userId}: ${error instanceof Error ? error.message : error}`,
      );
      return 'REMOTE';
    }
  }

  private async resolveUserId(userId?: string | null): Promise<string | undefined> {
    if (!userId) {
      return undefined;
    }

    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      return user?.id;
    } catch (error) {
      this.logger.warn(
        `Failed to resolve remote user ${userId}: ${error instanceof Error ? error.message : error}`,
      );
      return undefined;
    }
  }

  private async ensureSiteRecord(siteId: string) {
    if (!siteId) {
      return;
    }

    await this.prisma.site.upsert({
      where: { id: siteId },
      update: {},
      create: {
        id: siteId,
        name: siteId,
        color: '#2563EB',
      },
    });
  }
}
