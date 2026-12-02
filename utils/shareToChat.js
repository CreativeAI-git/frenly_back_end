import { PrismaClient } from "@prisma/client";
import { ChatEventEnum } from "./constants.js";
import { emitSocketEvent, markMessagesAsSeen } from "./socket.js";

const prisma = new PrismaClient();

function normalizeId(value) {
    const normalized = Number(value);
    return Number.isInteger(normalized) && normalized > 0 ? normalized : null;
}

function buildSharePayload({ type, item, baseurl }) {
    const id = item.id;
    const common = {
        shareType: type,
        id,
        ownerId: item.userId,
    };

    if (type === "post") {
        return {
            ...common,
            title: item.caption ?? "",
            image_url: item.image_url ?? null,
            url: `${baseurl || ""}/post/${id}`,
        };
    }

    if (type === "blog") {
        return {
            ...common,
            title: item.title ?? "",
            image_url: item.image_url ?? null,
            url: `${baseurl || ""}/blog/${id}`,
        };
    }

    return {
        ...common,
        title: item.title ?? "",
        description: item.description ?? "",
        video_url: item.video_url ?? null,
        thumbnail_url: item.thumbnail_url ?? null,
        url: `${baseurl || ""}/vlog/${id}`,
    };
}

async function findOrCreateChat({ senderId, chatId, receiverId }) {
    const chatIdInt = normalizeId(chatId);
    const receiverIdInt = normalizeId(receiverId);

    if (chatIdInt) {
        const chat = await prisma.chat.findFirst({
            where: {
                id: chatIdInt,
                participants: {
                    some: { id: senderId },
                },
            },
            include: { participants: true },
        });

        return { chat, created: false };
    }

    if (!receiverIdInt) {
        const activeChat = await prisma.activeChat.findFirst({
            where: { userId: senderId },
            orderBy: { updatedAt: "desc" },
            include: {
                chat: {
                    include: { participants: true },
                },
            },
        });

        if (activeChat?.chat) {
            return { chat: activeChat.chat, created: false };
        }

        const latestChat = await prisma.chat.findFirst({
            where: {
                participants: {
                    some: { id: senderId },
                },
            },
            orderBy: {
                updatedAt: "desc",
            },
            include: { participants: true },
        });

        return { chat: latestChat, created: false };
    }

    if (receiverIdInt === senderId) {
        return { chat: null, created: false };
    }

    let chat = await prisma.chat.findFirst({
        where: {
            AND: [
                { participants: { some: { id: senderId } } },
                { participants: { some: { id: receiverIdInt } } },
            ],
        },
        include: { participants: true },
    });

    if (chat) {
        return { chat, created: false };
    }

    chat = await prisma.chat.create({
        data: {
            name: "One on one chat",
            participants: {
                connect: [
                    { id: senderId },
                    { id: receiverIdInt },
                ],
            },
        },
        include: { participants: true },
    });

    return { chat, created: true };
}

export async function shareContentToChat({ req, item, type, baseurl }) {
    const senderId = normalizeId(req.user?.id);
    if (!senderId) {
        return {
            ok: false,
            status: 401,
            message: "Invalid authenticated user",
        };
    }

    const chatId = req.body?.chatId ?? req.body?.chat_id;
    const receiverId = req.body?.receiverId
        ?? req.body?.reciverId
        ?? req.body?.receiver_id
        ?? req.body?.userId
        ?? req.body?.toUserId;
    const { chat, created } = await findOrCreateChat({ senderId, chatId, receiverId });

    if (!chat) {
        return {
            ok: false,
            status: 400,
            message: "Open a chat before sharing or provide chatId/receiverId",
        };
    }

    const sharePayload = buildSharePayload({ type, item, baseurl });
    const attachmentUrl = sharePayload.thumbnail_url || sharePayload.image_url || sharePayload.video_url || null;

    const { createdMessage, updatedChat } = await prisma.$transaction(async (tx) => {
        const createdMessage = await tx.chatMessage.create({
            data: {
                content: JSON.stringify({
                    type: "share",
                    ...sharePayload,
                }),
                senderId,
                chatId: chat.id,
                isLink: 1,
                isLinkId: `${type}:${item.id}`,
                isUrl: sharePayload.url,
                attachmentType: `shared_${type}`,
                attachmentUrl,
                mimeType: "application/json",
                seen: false,
                is_read: false,
            },
        });

        const updatedChat = await tx.chat.update({
            where: { id: chat.id },
            data: { lastMessageId: createdMessage.id },
            include: { participants: true, lastMessage: true },
        });

        return { createdMessage, updatedChat };
    });

    const socketMessage = await prisma.chatMessage.findUnique({
        where: { id: createdMessage.id },
        include: { sender: true, chat: true },
    });

    const io = req.app.get("io");
    let userIdsInRoom = new Set();

    if (io) {
        const socketsInRoom = await io.in(chat.id.toString()).fetchSockets();
        userIdsInRoom = new Set(socketsInRoom.map((socket) => Number(socket.user?.id)).filter(Boolean));
    }

    for (const participant of updatedChat.participants) {
        const participantId = Number(participant.id);
        if (participantId === senderId) {
            continue;
        }

        if (created) {
            emitSocketEvent(req, participantId.toString(), ChatEventEnum.NEW_CHAT_EVENT, updatedChat);
        }

        if (userIdsInRoom.has(participantId)) {
            if (io && typeof markMessagesAsSeen === "function") {
                await markMessagesAsSeen(chat.id, participantId, io);
            }
        } else {
            const unread = await prisma.unreadCount.upsert({
                where: {
                    userId_chatId: {
                        userId: participantId,
                        chatId: chat.id,
                    },
                },
                update: { unreadCount: { increment: 1 } },
                create: { userId: participantId, chatId: chat.id, unreadCount: 1 },
            });

            emitSocketEvent(req, participantId.toString(), ChatEventEnum.UNREAD_COUNT_UPDATED, {
                chatId: chat.id,
                userId: participantId,
                unreadCount: unread.unreadCount,
            });
        }

        emitSocketEvent(req, participantId.toString(), ChatEventEnum.MESSAGE_RECEIVED_EVENT, socketMessage);
    }

    emitSocketEvent(req, chat.id.toString(), ChatEventEnum.MESSAGE_SENT_EVENT, socketMessage);

    return {
        ok: true,
        chat: updatedChat,
        message: socketMessage,
    };
}
