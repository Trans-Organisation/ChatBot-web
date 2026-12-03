import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatController } from './chat.controller.js';
import { ChatService } from './chat.service.js';

describe('ChatController — routage et sécurité du mode email', () => {
  const service = {
    handleMessage: vi.fn().mockResolvedValue({ reply: 'web' }),
    handleEmail: vi.fn().mockResolvedValue({ reponse_trouvee: true }),
  };
  const controller = new ChatController(service as unknown as ChatService);

  beforeEach(() => {
    process.env.API_SECRET_KEY = 'cle-de-test';
    vi.clearAllMocks();
  });
  afterEach(() => {
    delete process.env.API_SECRET_KEY;
  });

  it('sans canal : appelle le chat web avec les mêmes paramètres qu’avant', async () => {
    await controller.handleChat({ sessionId: 's1', content: 'Bonjour', discipline: 'trail' });
    expect(service.handleMessage).toHaveBeenCalledWith('s1', 'Bonjour', 'trail');
    expect(service.handleEmail).not.toHaveBeenCalled();
  });

  it('canal web : ne demande aucun jeton', async () => {
    await controller.handleChat({ sessionId: 's1', content: 'Bonjour', canal: 'web' });
    expect(service.handleMessage).toHaveBeenCalledWith('s1', 'Bonjour', 'general');
  });

  it.each([
    ['absent', undefined],
    ['vide', ''],
    ['sans "Bearer"', 'cle-de-test'],
    ['invalide', 'Bearer mauvaise-cle'],
  ])('canal email avec jeton %s → 401', async (_label, auth) => {
    await expect(
      controller.handleChat({ sessionId: '', content: 'Bonjour', canal: 'email' }, auth),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(service.handleEmail).not.toHaveBeenCalled();
  });

  it('canal email refusé si API_SECRET_KEY n’est pas configurée', async () => {
    delete process.env.API_SECRET_KEY;
    await expect(
      controller.handleChat({ sessionId: '', content: 'Bonjour', canal: 'email' }, 'Bearer '),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('canal email avec le bon jeton → handleEmail', async () => {
    await controller.handleChat(
      { sessionId: '', content: 'Bonjour', canal: 'email', objet: 'Tarifs', expediteur: 'a@b.fr' },
      'Bearer cle-de-test',
    );
    expect(service.handleEmail).toHaveBeenCalledWith('Bonjour', 'general', 'a@b.fr', 'Tarifs');
  });

  it('canal email avec un corps vide → 400', async () => {
    await expect(
      controller.handleChat({ sessionId: '', content: '  ', canal: 'email' }, 'Bearer cle-de-test'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('canal inconnu → 400', async () => {
    await expect(
      controller.handleChat({ sessionId: '', content: 'x', canal: 'sms' as never }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ChatService.handleEmail — traitement de la réponse Mistral', () => {
  const complete = vi.fn();
  const scraper = { searchOfficialUrls: vi.fn() };
  const vector = { searchSimilarChunks: vi.fn() };
  let service: ChatService;

  beforeEach(() => {
    process.env.MISTRAL_API_KEY = 'factice';
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    service = new ChatService({} as never, vector as never, scraper as never);
    (service as unknown as { mistral: unknown }).mistral = { chat: { complete } };
    scraper.searchOfficialUrls.mockResolvedValue([]);
    vector.searchSimilarChunks.mockResolvedValue([
      { content: 'Le tarif est de 78 €.', metadata: { url: 'https://x' }, discipline: 'general', distance: 0.2 },
    ]);
  });

  const mistralReturns = (content: string) =>
    complete.mockResolvedValue({ choices: [{ message: { content } }] });

  it('renvoie la réponse JSON de Mistral et active le mode JSON', async () => {
    mistralReturns(
      JSON.stringify({ reponse_trouvee: true, objet_suggere: 'Re: Tarifs', corps_email: 'Bonjour,\n\n78 €.' }),
    );
    const result = await service.handleEmail('Quel est le tarif ?', 'general', 'a@b.fr', 'Tarifs');
    expect(result).toEqual({ reponse_trouvee: true, objet_suggere: 'Re: Tarifs', corps_email: 'Bonjour,\n\n78 €.' });
    expect(complete.mock.calls[0][0].responseFormat).toEqual({ type: 'json_object' });
  });

  it('sans extrait RAG pertinent : false, sans appeler Mistral', async () => {
    vector.searchSimilarChunks.mockResolvedValue([]);
    const result = await service.handleEmail('Question hors sujet', 'general', undefined, 'Hors sujet');
    expect(result).toEqual({ reponse_trouvee: false, objet_suggere: 'Re: Hors sujet', corps_email: '' });
    expect(complete).not.toHaveBeenCalled();
  });

  it('JSON invalide → false', async () => {
    mistralReturns('ceci n’est pas du JSON');
    const result = await service.handleEmail('Question ?', 'general');
    expect(result.reponse_trouvee).toBe(false);
    expect(result.corps_email).toBe('');
  });

  it('reponse_trouvee true mais corps vide → false', async () => {
    mistralReturns(JSON.stringify({ reponse_trouvee: true, objet_suggere: 'Re: x', corps_email: '  ' }));
    expect((await service.handleEmail('Question ?', 'general')).reponse_trouvee).toBe(false);
  });

  it('reponse_trouvee false → corps vidé même si Mistral en fournit un', async () => {
    mistralReturns(JSON.stringify({ reponse_trouvee: false, objet_suggere: 'Re: x', corps_email: 'texte' }));
    expect((await service.handleEmail('Question ?', 'general')).corps_email).toBe('');
  });

  it('erreur Mistral → false (pas d’exception)', async () => {
    complete.mockRejectedValue(new Error('API down'));
    const result = await service.handleEmail('Question ?', 'general', undefined, 'Sujet');
    expect(result).toEqual({ reponse_trouvee: false, objet_suggere: 'Re: Sujet', corps_email: '' });
  });

  it.each([
    [undefined, "Re: Votre demande concernant La Transju'"],
    ['Inscription', 'Re: Inscription'],
    ['RE: Inscription', 'RE: Inscription'],
  ])('objet %s → objet suggéré par défaut %s', async (objet, attendu) => {
    vector.searchSimilarChunks.mockResolvedValue([]);
    expect((await service.handleEmail('Question ?', 'general', undefined, objet)).objet_suggere).toBe(attendu);
  });
});
