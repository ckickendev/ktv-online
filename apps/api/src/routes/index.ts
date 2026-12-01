import { Router } from 'express';
import { healthRoutes } from './health.routes.js';
import { userRoutes } from '../modules/users/user.routes.js';
import { roomRoutes } from '../modules/rooms/room.routes.js';
import { authRoutes } from '../modules/auth/auth.routes.js';
import { chatRoutes } from '../modules/chat/chat.routes.js';
import { voiceRoutes } from '../modules/voice/voice.routes.js';
import { karaokeRoutes } from '../modules/karaoke/karaoke.routes.js';
import { invitationRoutes } from '../modules/rooms/invitation.routes.js';
import { historyRoutes } from '../modules/history/history.routes.js';
import { friendshipRoutes } from '../modules/friends/friendship.routes.js';
import { micRoutes } from '../modules/mic/mic.routes.js';
import { spatialRoutes } from '../modules/spatial/spatial.routes.js';

export const apiV1Router = Router();

apiV1Router.use('/', healthRoutes);
apiV1Router.use('/auth', authRoutes);
apiV1Router.use('/users', userRoutes);
apiV1Router.use('/rooms', roomRoutes);
apiV1Router.use('/invitations', invitationRoutes);
apiV1Router.use('/history', historyRoutes);
apiV1Router.use('/friends', friendshipRoutes);
apiV1Router.use('/', chatRoutes);
apiV1Router.use('/', voiceRoutes);
apiV1Router.use('/', karaokeRoutes);
apiV1Router.use('/', micRoutes);
apiV1Router.use('/', spatialRoutes);
