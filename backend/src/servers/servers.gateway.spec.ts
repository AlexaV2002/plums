import { PrismaService } from '../prisma/prisma.service';
import { MessagesGateway } from '../messages/messages.gateway';
import { ServersGateway } from './servers.gateway';
import { ServersService } from './servers.service';

describe('ServersGateway rooms', () => {
  const prisma = {
    serverMember: { findUnique: jest.fn() },
    channel: { findMany: jest.fn() },
  };
  const gateway = new ServersGateway(prisma as unknown as PrismaService);

  beforeEach(() => jest.clearAllMocks());

  it('requires identification and membership for server:join', async () => {
    const client = { data: {}, join: jest.fn(), emit: jest.fn() };
    await gateway.joinServer({ serverId: 'server-1' }, client as never);
    expect(prisma.serverMember.findUnique).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();

    client.data = {
      userId: 'user-1',
      authExpiresAt: Date.now() + 60000,
      identityVersion: 1,
    };
    prisma.serverMember.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'member-1' });
    await gateway.joinServer({ serverId: 'server-1' }, client as never);
    expect(client.join).not.toHaveBeenCalled();
    await gateway.joinServer({ serverId: 'server-1' }, client as never);
    expect(client.join).toHaveBeenCalledWith('server:server-1');
  });

  it('evicts the removed user from server and its channels only', async () => {
    prisma.channel.findMany.mockResolvedValue([{ id: 'channel-1' }]);
    const target = {
      data: { userId: 'user-1' },
      rooms: new Set(['server:server-1', 'channel:channel-1', 'channel:other']),
      leave: jest.fn(),
    };
    const other = {
      data: { userId: 'user-2' },
      rooms: new Set(['server:server-1']),
      leave: jest.fn(),
    };
    gateway.server = {
      fetchSockets: jest.fn().mockResolvedValue([target, other]),
    } as never;

    await gateway.evictUserFromServer('server-1', 'user-1');
    expect(target.leave).toHaveBeenCalledWith('server:server-1');
    expect(target.leave).toHaveBeenCalledWith('channel:channel-1');
    expect(target.leave).not.toHaveBeenCalledWith('channel:other');
    expect(other.leave).not.toHaveBeenCalled();
  });

  it('rejects a join after JWT expiry even before the expiry timer runs', async () => {
    const expireSession = jest.fn();
    const client = {
      data: {
        userId: 'user-1',
        authExpiresAt: Date.now() - 1,
        identityVersion: 1,
        expireSession,
      },
      join: jest.fn(),
    };
    await gateway.joinServer({ serverId: 'server-1' }, client as never);
    expect(expireSession).toHaveBeenCalledTimes(1);
    expect(prisma.serverMember.findUnique).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
  });

  it('rejects an in-flight join after account identity changes', async () => {
    let finishLookup!: (member: { id: string }) => void;
    prisma.serverMember.findUnique.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = resolve;
        }),
    );
    const client = {
      data: {
        userId: 'user-1',
        authExpiresAt: Date.now() + 60000,
        identityVersion: 1,
      },
      join: jest.fn(),
    };
    const joining = gateway.joinServer(
      { serverId: 'server-1' },
      client as never,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    client.data.userId = 'user-2';
    client.data.identityVersion = 2;
    finishLookup({ id: 'member-1' });
    await joining;
    expect(client.join).not.toHaveBeenCalled();
  });

  it('finishes a pending server join before kick and leaves no room after kick', async () => {
    const member = {
      id: 'member-1',
      serverId: 'server-race',
      userId: 'user-1',
    };
    let finishLookup!: (value: typeof member) => void;
    let lookupStarted!: () => void;
    const lookupReady = new Promise<void>(
      (resolve) => (lookupStarted = resolve),
    );
    const rooms = new Set(['socket-1']);
    const socket = {
      data: {
        userId: 'user-1',
        authExpiresAt: Date.now() + 60_000,
        identityVersion: 1,
      },
      rooms,
      join: jest.fn((room: string) => rooms.add(room)),
      leave: jest.fn((room: string) => rooms.delete(room)),
      emit: jest.fn(),
    };
    const db = {
      serverMember: {
        findUnique: jest.fn(({ where }: { where: { id?: string } }) =>
          where.id
            ? Promise.resolve(member)
            : new Promise<typeof member>((resolve) => {
                finishLookup = resolve;
                lookupStarted();
              }),
        ),
        delete: jest.fn().mockResolvedValue(member),
      },
      channel: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const raceGateway = new ServersGateway(db as unknown as PrismaService);
    raceGateway.server = {
      fetchSockets: jest.fn().mockResolvedValue([socket]),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    } as never;
    const service = new ServersService(db as never, raceGateway, {
      assertPermission: jest.fn().mockResolvedValue({ ownerId: 'owner' }),
    } as never);

    const joining = raceGateway.joinServer(
      { serverId: 'server-race' },
      socket as never,
    );
    await lookupReady;
    const kicking = service.kickServerMember('owner', 'server-race', member.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.serverMember.delete).not.toHaveBeenCalled();
    finishLookup(member);
    await Promise.all([joining, kicking]);

    expect(socket.join).toHaveBeenCalledWith('server:server-race');
    expect(socket.leave).toHaveBeenCalledWith('server:server-race');
    expect(socket.rooms.has('server:server-race')).toBe(false);
  });

  it('finishes a pending channel join before kick and blocks later messages', async () => {
    const member = {
      id: 'member-1',
      serverId: 'server-race',
      userId: 'user-1',
    };
    let finishLookup!: (value: typeof member) => void;
    let lookupStarted!: () => void;
    const lookupReady = new Promise<void>(
      (resolve) => (lookupStarted = resolve),
    );
    const rooms = new Set(['socket-1']);
    const socket = {
      data: {
        userId: 'user-1',
        authExpiresAt: Date.now() + 60_000,
        identityVersion: 1,
      },
      rooms,
      join: jest.fn((room: string) => rooms.add(room)),
      leave: jest.fn((room: string) => rooms.delete(room)),
      emit: jest.fn(),
    };
    const db = {
      serverMember: {
        findUnique: jest.fn(({ where }: { where: { id?: string } }) =>
          where.id
            ? Promise.resolve(member)
            : new Promise<typeof member>((resolve) => {
                finishLookup = resolve;
                lookupStarted();
              }),
        ),
        delete: jest.fn().mockResolvedValue(member),
      },
      channel: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'channel-1',
          serverId: 'server-race',
          permissions: { canView: true },
          server: { ownerId: 'owner' },
        }),
        findMany: jest.fn().mockResolvedValue([{ id: 'channel-1' }]),
      },
    };
    const raceGateway = new ServersGateway(db as unknown as PrismaService);
    raceGateway.server = {
      fetchSockets: jest.fn().mockResolvedValue([socket]),
      to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    } as never;
    const messages = new MessagesGateway(db as unknown as PrismaService);
    messages.server = {
      to: jest.fn((room: string) => ({
        emit: (name: string, payload: unknown) => {
          if (rooms.has(room)) socket.emit(name, payload);
        },
      })),
    } as never;
    const service = new ServersService(db as never, raceGateway, {
      assertPermission: jest.fn().mockResolvedValue({ ownerId: 'owner' }),
    } as never);

    const ack = jest.fn();
    const joining = messages.joinChannel(
      { channelId: 'channel-1' },
      socket as never,
      ack,
    );
    await lookupReady;
    const kicking = service.kickServerMember('owner', 'server-race', member.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.serverMember.delete).not.toHaveBeenCalled();
    finishLookup(member);
    await Promise.all([joining, kicking]);

    expect(ack).toHaveBeenCalledWith({ joined: true, channelId: 'channel-1' });
    expect(socket.rooms.has('channel:channel-1')).toBe(false);
    messages.emitMessageNew('channel-1', { id: 'after-kick' });
    expect(socket.emit).not.toHaveBeenCalledWith('message:new', {
      id: 'after-kick',
    });
  });
});
