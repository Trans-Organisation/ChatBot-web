export type ChatCanal = 'web' | 'email';

export class ChatRequestDto {
  /** Obligatoire en mode web. Optionnel en mode email. */
  sessionId!: string;
  content!: string;
  discipline?: string;
  /** Canal d'origine de la demande : "web" (par défaut) ou "email". */
  canal?: ChatCanal;
  /** Adresse de l'expéditeur de l'e-mail (mode email uniquement). */
  expediteur?: string;
  /** Objet de l'e-mail reçu (mode email uniquement). */
  objet?: string;
}

export interface EmailReplyDto {
  reponse_trouvee: boolean;
  objet_suggere: string;
  corps_email: string;
}
