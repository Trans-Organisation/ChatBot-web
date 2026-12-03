import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ChatService } from './chat.service.js';
import { ChatRequestDto } from './dto/chat-request.dto.js';

@Controller('chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Post()
  async handleChat(
    @Body() body: ChatRequestDto,
    @Headers('authorization') authorization?: string,
  ) {
    const canal = body.canal ?? 'web';

    if (canal === 'email') {
      this.assertValidApiKey(authorization);
      if (typeof body.content !== 'string' || body.content.trim() === '') {
        throw new BadRequestException('Le champ "content" (corps de l\'e-mail) est obligatoire.');
      }
      return this.chatService.handleEmail(
        body.content,
        body.discipline ?? 'general',
        body.expediteur,
        body.objet,
      );
    }

    if (canal !== 'web') {
      throw new BadRequestException('Le champ "canal" doit valoir "web" ou "email".');
    }

    // Mode web : comportement strictement identique à l'existant.
    return this.chatService.handleMessage(
      body.sessionId,
      body.content,
      body.discipline ?? 'general',
    );
  }

  private assertValidApiKey(authorization?: string): void {
    const expected = process.env.API_SECRET_KEY;
    if (!expected) {
      // Sans clé configurée, on refuse tout accès au mode email plutôt que de l'ouvrir.
      console.error('[Auth] API_SECRET_KEY non défini : mode email désactivé.');
      throw new UnauthorizedException('Jeton d\'API invalide ou manquant.');
    }

    const match = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? '');
    const provided = match?.[1]?.trim();
    if (!provided) {
      throw new UnauthorizedException('Jeton d\'API invalide ou manquant.');
    }

    // Comparaison à temps constant (hash pour obtenir des buffers de même longueur).
    const a = createHash('sha256').update(provided).digest();
    const b = createHash('sha256').update(expected).digest();
    if (!timingSafeEqual(a, b)) {
      throw new UnauthorizedException('Jeton d\'API invalide ou manquant.');
    }
  }
}
