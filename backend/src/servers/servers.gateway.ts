import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import {
  getActiveSocketIdentity,
  isSocketIdentityCurrent,
  joinProtectedRoom,
} from '../users/users.gateway';

const serverRoomOperations = new Map<string, Promise<void>>();

export async function withServerRoomLock<T>(
  serverId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = serverRoomOperations.get(serverId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  serverRoomOperations.set(serverId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (serverRoomOperations.get(serverId) === current) {
      serverRoomOperations.delete(serverId);
    }
  }
}

export type MemberLeavePayload = {
  serverId: string;
  userId: string;
  memberId: string;
  reason: 'leave' | 'kick' | 'ban';
};

export type MemberJoinPayload = {
  id: string;
  serverId: string;
  userId: string;
  joinedAt: Date;
  user: {
    id: string;
    username: string;
    avatarUrl: string | null;
    status: string;
    bio: string | null;
  };
};

export type RolePayload = {
  id: string;
  name: string;
  color: string | null;
  position: number;
};

export type RoleEventPayload = {
  serverId: string;
  role: RolePayload;
};

export type RoleDeletePayload = {
  serverId: string;
  roleId: string;
};

export type MemberRolesUpdatePayload = {
  serverId: string;
  memberId: string;
  userId: string;
  roles: RolePayload[];
};

@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
export class ServersGateway {
  @WebSocketServer()
  server!: Server;

  constructor(private readonly prisma: PrismaService) {}

  @SubscribeMessage('server:join')
  async joinServer(
    @MessageBody() payload: { serverId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    const identity = getActiveSocketIdentity(client);
    if (typeof payload?.serverId !== 'string' || !identity) {
      return;
    }

    const serverId = payload.serverId;
    await withServerRoomLock(serverId, async () => {
      if (!isSocketIdentityCurrent(client, identity)) return;
      const member = await this.prisma.serverMember.findUnique({
        where: {
          serverId_userId: {
            serverId,
            userId: identity.userId,
          },
        },
      });
      if (!isSocketIdentityCurrent(client, identity)) return;
      if (!member) {
        client.emit('server:error', {
          serverId,
          error: 'Нет доступа к серверу',
        });
        return;
      }

      await joinProtectedRoom(client, this.getServerRoom(serverId), identity);
    });
  }

  @SubscribeMessage('server:leave')
  async leaveServer(
    @MessageBody() payload: { serverId?: string },
    @ConnectedSocket() client: Socket,
  ) {
    if (typeof payload?.serverId !== 'string') {
      return;
    }

    await client.leave(this.getServerRoom(payload.serverId));
  }

  emitMemberLeave(payload: MemberLeavePayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('member:leave', payload);
  }

  emitMemberJoin(payload: MemberJoinPayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('member:join', payload);
  }

  emitServerIconUpdate(serverId: string, url: string | null, revision: number) {
    this.server?.to(this.getServerRoom(serverId)).emit('profile-image:update', {
      serverId,
      url,
      revision,
    });
  }

  emitRoleNew(payload: RoleEventPayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('role:new', payload);
  }

  emitRoleUpdate(payload: RoleEventPayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('role:update', payload);
  }

  emitRoleDelete(payload: RoleDeletePayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('role:delete', payload);
  }

  emitMemberRolesUpdate(payload: MemberRolesUpdatePayload) {
    this.server
      .to(this.getServerRoom(payload.serverId))
      .emit('member:roles:update', payload);
  }

  async evictUserFromServer(serverId: string, userId: string) {
    return withServerRoomLock(serverId, () =>
      this.evictUserFromServerWhileLocked(serverId, userId),
    );
  }

  // Called by ServersService while it holds the lock across DB mutation.
  async evictUserFromServerWhileLocked(serverId: string, userId: string) {
    const channels = await this.prisma.channel.findMany({
      where: { serverId },
      select: { id: true },
    });
    const rooms = new Set([
      this.getServerRoom(serverId),
      ...channels.map((channel) => `channel:${channel.id}`),
    ]);
    for (const socket of await this.server.fetchSockets()) {
      if ((socket.data as { userId?: string }).userId !== userId) continue;
      for (const room of rooms) {
        if (socket.rooms.has(room)) await Promise.resolve(socket.leave(room));
      }
    }
  }

  async evictServerRooms(serverId: string, channelIds: string[]) {
    const rooms = [
      this.getServerRoom(serverId),
      ...channelIds.map((id) => `channel:${id}`),
    ];
    for (const room of rooms) {
      for (const socket of await this.server.in(room).fetchSockets()) {
        await Promise.resolve(socket.leave(room));
      }
    }
  }

  private getServerRoom(serverId: string) {
    return `server:${serverId}`;
  }
}
