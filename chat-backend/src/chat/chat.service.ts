import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { VectorService } from '../vector/vector.service.js';
import { WebScraperService } from '../ingestion/web-scraper.service.js';
import { DISCIPLINE_LABELS, normalizeDiscipline } from '../ingestion/discipline.util.js';
import { currentEdition, detectEdition, isOutdatedEdition } from '../ingestion/edition.util.js';
import { Mistral } from '@mistralai/mistralai';

@Injectable()
export class ChatService {
  private mistral: Mistral;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(VectorService) private readonly vectorService: VectorService,
    @Inject(WebScraperService) private readonly webScraper: WebScraperService,
  ) {
    const apiKey = process.env.MISTRAL_API_KEY;
    if (!apiKey) {
      throw new Error('MISTRAL_API_KEY is not defined in the environment variables.');
    }

    this.mistral = new Mistral({
      apiKey,
    });
  }

  async handleMessage(sessionId: string, content: string, disciplineInput?: string) {
    const discipline = normalizeDiscipline(disciplineInput);
    const sectionLabel = DISCIPLINE_LABELS[discipline];

    await this.prisma.message.create({
      data: {
        content,
        sender: 'utilisateur',
        sessionId,
      },
    });

    let aiReply = this.getFallbackResponse(content, 'error');

    try {
      const dbMessages = await this.prisma.message.findMany({
        where: { sessionId },
        orderBy: { createdAt: 'asc' },
      });
      const formattedHistory = dbMessages.slice(0, -1).slice(-10).map((msg) => ({
        role: msg.sender === 'utilisateur' ? ('user' as const) : ('assistant' as const),
        content: msg.content,
      }));

      // Réécrit la question en question autonome (résout « et le jeudi ? », « et pour les enfants ? »…)
      // pour que la recherche ne dépende plus d'une concaténation brute de l'historique.
      const ragQuery = await this.rewriteQuestion(content, formattedHistory, sectionLabel);

      const DISTANCE_THRESHOLD = Number(process.env.RAG_DISTANCE_THRESHOLD ?? 0.55);
      const language = this.detectLanguage(content);
      const languageName = language === 'en' ? 'English' : language === 'es' ? 'Spanish' : 'French';
      const officialUrls = (process.env.WEB_INGEST_URLS ?? '').split(',');
      const livePages = await this.webScraper.searchOfficialUrls(officialUrls, ragQuery);
      const officialPages = livePages.filter(
        (page) => !isOutdatedEdition(detectEdition(page.url, page.title), `${content} ${ragQuery}`),
      );
      const relevantChunks = await this.vectorService.searchSimilarChunks(
        ragQuery,
        12,
        discipline,
        DISTANCE_THRESHOLD,
      );

      const validChunks = relevantChunks
        .filter(
          (chunk) => chunk.distance <= DISTANCE_THRESHOLD || (chunk.fromKeyword && chunk.distance <= 0.72),
        )
        // Écarte les documents d'éditions passées (ex. « Résultats 2024 ») sauf si la question cite cette année.
        .filter((chunk) => {
          const edition =
            typeof chunk.metadata?.edition === 'number'
              ? chunk.metadata.edition
              : detectEdition(chunk.metadata?.url, chunk.metadata?.fileName, chunk.metadata?.title);
          return !isOutdatedEdition(edition, `${content} ${ragQuery}`);
        });
      
      console.log(`[RAG Debug] Chunks trouvés:`, relevantChunks.map(c => ({
        distance: c.distance,
        source: c.metadata?.source,
        url: c.metadata?.url,
        preview: c.content.slice(0, 60) + '...',
      })));
      console.log(`[RAG Debug] Chunks valides (<= ${DISTANCE_THRESHOLD}):`, validChunks.length);
      console.log(`[RAG Debug] Pages officielles en direct:`, officialPages.map((page) => ({
        score: page.score,
        url: page.url,
      })));

      if (officialPages.length === 0 && validChunks.length === 0) {
        aiReply = this.getFallbackResponse(content, 'not-found');
      } else {
        const liveContext = officialPages
          .map((page, index) =>
            `[SOURCE ${index + 1} | ${page.title} | ${page.url}]\n${page.content.slice(0, 6000)}`,
          )
          .join('\n---\n');
        const vectorContext = validChunks
          .map((chunk, index) => {
            const title = chunk.metadata?.title ?? chunk.metadata?.fileName ?? '';
            const source =
              chunk.metadata?.url ??
              chunk.metadata?.filePath ??
              chunk.metadata?.source ??
              'document officiel';
            return `[SOURCE ${officialPages.length + index + 1} | ${title} | ${source}]\n${chunk.content}`;
          })
          .join('\n---\n');
        const contextText = [liveContext, vectorContext].filter(Boolean).join('\n---\n');

      const disciplineInstruction =
        discipline === 'general'
          ? `L'utilisateur consulte actuellement le portail général de La Transju' (aucune épreuve spécifique sélectionnée).
Ne mélange jamais les règlements entre les différentes épreuves. Si la question porte sur un sujet qui dépend de l'épreuve (matériel obligatoire, dates, dossards, barrières horaires, tarifs) sans que l'épreuve soit précisée, demande-lui de préciser son épreuve (La Transju' Trails, La Transju' Cyclo, La Transju' ski de fond ou La Transju' Jeunes).`
          : `L'utilisateur consulte actuellement la section ${sectionLabel}.
Priorise les informations de cet événement (${sectionLabel}) en cas de question ambiguë (matériel obligatoire, dates, dossards, barrières horaires, tarifs), et ne mélange jamais les règlements entre les différentes épreuves.`;

      const today = new Date();
      const todayText = today.toLocaleDateString('fr-FR', {
        timeZone: 'Europe/Paris',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
      const ageHint = this.buildAgeHint(`${content} ${ragQuery}`, today);

      const systemPrompt = {
        role: 'system' as const,
        content: `Tu es l'assistant officiel de l'événement sportif La Transju'.
${disciplineInstruction}
LANGUE DE RÉPONSE OBLIGATOIRE : ${languageName}.
Réponds entièrement dans cette langue, même si le contexte ou l'historique est dans une autre langue.
N'utilise jamais le français si LANGUE DE RÉPONSE vaut English ou Spanish.
Réponds de façon directe et utile, sans traduire les noms propres, URLs, devises ou nombres.
DATE DU JOUR : ${todayText}. C'est la seule date actuelle valable : ne te fie jamais à ta propre notion de l'année en cours.
CALCULS : pour tout calcul (âge, année de naissance, durée, écart de dates, total), ne calcule pas de tête. Utilise en priorité les « Calculs vérifiés » fournis dans le message utilisateur ; sinon pose l'opération pas à pas avant de donner le résultat, à partir de la DATE DU JOUR ci-dessus.

RÈGLES DE FIABILITÉ (priorité absolue) :
1. Réponds uniquement avec des informations écrites explicitement dans le contexte fourni. N'utilise jamais tes connaissances générales.
2. N'invente, ne déduis et ne complète rien : pas de date, d'heure, de lieu, de prix, de nom, de lien ou de condition qui ne figure pas mot pour mot dans le contexte. Ne combine pas deux extraits pour en tirer une conclusion non écrite.
3. Si le contexte contient seulement une partie de la réponse, donne uniquement la partie présente et dis clairement ce qui manque, puis invite à contacter l'organisation.
4. Si une information provient d'un document d'une édition antérieure (année différente de l'édition actuelle), ne la présente pas comme valable pour l'édition actuelle : signale l'année concernée ou ignore-la.
5. Si plusieurs sources se contredisent, signale la contradiction au lieu de choisir.
6. Fais particulièrement attention au nom du document source (ex. Marathon, Trail, Transjurassienne) : n'applique jamais la règle d'une épreuve à une autre épreuve.
7. Ne confonds jamais le Marathon Franco-Suisse (Reglement-Marathon-Franco-Suisse.pdf) avec le parcours 42 km de La Transju' Trail (Reglement-Trail-2027.pdf). Si la question porte sur « le Marathon », appuie-toi en priorité sur Reglement-Marathon-Franco-Suisse.pdf.
8. Reste concis et reprends les chiffres, dates et noms tels qu'ils sont écrits.
9. FORMAT : tu rédiges uniquement le corps d'une réponse d'e-mail. N'écris ni formule d'appel (« Bonjour »), ni formule de politesse finale (« Bonne journée », « Cordialement »), ni mention de réponse automatique : ils sont ajoutés automatiquement. Va droit au contenu, en phrases courtes et en paragraphes séparés par une ligne vide (listes à puces autorisées si utile).

SOURCES : termine ta réponse par une ligne « Source : <nom du document ou URL> » en recopiant le titre/URL de l'étiquette [SOURCE n | titre | url] utilisée. N'écris jamais « Extrait », « SOURCE n » ni un numéro.

Si l'information demandée est totalement absente du contexte, réponds dans la langue de la question avec l'équivalent de :
"Désolé, je ne trouve pas cette information dans les documents officiels. Pour toute question, n'hésitez pas à contacter l'organisation par e-mail à : contact@latransju.com"
Ne renvoie pas cette réponse de secours si le contexte contient la réponse, même si elle se trouve dans un tableau ou une liste.`,
      };

      const response = await this.mistral.chat.complete({
        model: 'mistral-small-latest',
        temperature: 0.0, // 👈 0.0 pour empêcher l'IA d'improviser ou de deviner
        messages: [
          systemPrompt,
          ...formattedHistory,
          {
            role: 'user' as const,
            content: `LANGUE DE RÉPONSE : ${languageName}\nQuestion : ${content}${ragQuery !== content ? `\nQuestion reformulée : ${ragQuery}` : ''}${ageHint}\n\nContexte officiel à utiliser :\n${contextText}`,
          },
        ],
      });

      if (response.choices && response.choices.length > 0) {
        const messageContent = response.choices[0]?.message?.content;
        if (typeof messageContent === 'string') {
          aiReply = messageContent;
        }

      }
    }
  } catch (error) {
      console.error('Erreur lors du traitement du message dans ChatService :', error);
    }

    const finalReply = this.formatAsEmail(aiReply, content);

    await this.prisma.message.create({
      data: {
        content: finalReply,
        sender: 'ai',
        sessionId,
      },
    });

    return {
      reply: finalReply,
    };
  }

  /**
   * Pré-calcule l'année de naissance quand l'utilisateur donne un âge (« mon fils a 8 ans »).
   * Les LLM se trompent sur ce type d'arithmétique et ne connaissent pas la date du jour.
   */
  private buildAgeHint(text: string, today: Date): string {
    const match = text.match(/(?<!\d)(\d{1,2})\s*(ans|an|years?\s*old|años|año)\b/i);
    if (!match) return '';
    const age = Number(match[1]);
    if (age < 1 || age > 99) return '';

    const year = Number(
      today.toLocaleDateString('en-CA', { timeZone: 'Europe/Paris', year: 'numeric' }),
    );
    const edition = currentEdition();
    const afterBirthday = year - age;
    const beforeBirthday = year - age - 1;
    return `\n\nCalculs vérifiés (à utiliser tels quels, ne pas recalculer) :
- Nous sommes en ${year}. Une personne de ${age} ans est née en ${afterBirthday} si son anniversaire de ${year} est déjà passé, sinon en ${beforeBirthday}.
- Âge atteint pendant l'année ${edition} : ${edition - afterBirthday} ans si née en ${afterBirthday}, ${edition - beforeBirthday} ans si née en ${beforeBirthday}.
- Si la date d'anniversaire n'est pas connue, donne les deux années possibles.`;
  }

  /**
   * Habille la réponse en e-mail : formule d'appel, corps, formule de politesse,
   * mention de réponse automatique. Ajouté côté code pour rester identique à chaque réponse.
   */
  private formatAsEmail(body: string, question: string): string {
    const language = this.detectLanguage(question);
    const text = {
      fr: { hello: 'Bonjour,', bye: 'Bonne journée.', auto: '(Ceci est une réponse automatique)' },
      en: { hello: 'Hello,', bye: 'Have a nice day.', auto: '(This is an automated response)' },
      es: { hello: 'Hola,', bye: 'Que tenga un buen día.', auto: '(Esta es una respuesta automática)' },
    }[language];

    // Retire une éventuelle formule d'appel ou de politesse ajoutée malgré la consigne.
    const cleaned = body
      .trim()
      .replace(/^(bonjour|hello|hi|hola)[^\n]*\n+/i, '')
      .replace(/\n+(bonne journée|cordialement|bien cordialement|have a nice day|best regards|que tenga un buen día|saludos)[^\n]*$/i, '')
      .trim();

    return `${text.hello}\n\n${cleaned}\n\n${text.bye}\n\n*${text.auto}*`;
  }

  /**
   * Transforme la question (souvent une relance courte) en question autonome pour la recherche.
   * En cas d'échec, on retombe sur la question brute.
   */
  private async rewriteQuestion(
    question: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    sectionLabel: string,
  ): Promise<string> {
    if (history.length === 0) return question;

    try {
      const transcript = history
        .slice(-6)
        .map((msg) => `${msg.role === 'user' ? 'Utilisateur' : 'Assistant'} : ${msg.content.slice(0, 500)}`)
        .join('\n');
      const response = await this.mistral.chat.complete({
        model: 'mistral-small-latest',
        temperature: 0,
        maxTokens: 120,
        messages: [
          {
            role: 'system',
            content: `Tu reformules la dernière question d'un utilisateur en une question autonome, compréhensible sans l'historique, pour une recherche documentaire sur ${sectionLabel}.
Règles : conserve la langue de la question ; remplace les références implicites (« et le jeudi ? », « et pour eux ? ») par les sujets explicites de la conversation ; n'ajoute aucune information absente de la conversation ; si la question est déjà autonome, recopie-la telle quelle. Réponds uniquement par la question reformulée, sans commentaire.`,
          },
          {
            role: 'user',
            content: `Historique :\n${transcript}\n\nDernière question : ${question}`,
          },
        ],
      });
      const rewritten = response.choices?.[0]?.message?.content;
      if (typeof rewritten === 'string' && rewritten.trim().length > 0 && rewritten.length < 400) {
        return rewritten.trim();
      }
    } catch (error) {
      console.error('Réécriture de la question impossible, utilisation de la question brute :', error);
    }
    return question;
  }

  private getFallbackResponse(
    question: string,
    type: 'not-found' | 'error',
  ): string {
    const language = this.detectLanguage(question);

    if (type === 'error') {
      return language === 'en'
        ? 'Sorry, an error occurred while communicating with the assistant.'
        : language === 'es'
          ? 'Lo siento, se produjo un error al comunicarse con el asistente.'
          : "Désolé, une erreur est survenue lors de la communication avec l'assistant.";
    }

    return language === 'en'
      ? "Sorry, I couldn't find this information in La Transju' official documents. For any questions, please contact the organization by email at contact@latransju.com."
      : language === 'es'
        ? "Lo siento, no encuentro esta información en los documentos oficiales de La Transju'. Para cualquier pregunta, contacte con la organización por correo electrónico: contact@latransju.com."
        : "Désolé, je ne trouve pas cette information dans les documents officiels. Pour toute question, n'hésitez pas à contacter l'organisation par e-mail à : contact@latransju.com.";
  }

  private detectLanguage(question: string): 'fr' | 'en' | 'es' {
    const normalized = question
      .toLocaleLowerCase('fr-FR')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '');
    const scores = {
      fr: this.countLanguageMatches(normalized, [
        'quel', 'quelle', 'quels', 'quelles', 'sont', 'dans', 'pour', 'avec',
        'tarif', 'prix', 'combien', 'comment', 'ou', 'inscription', 'est', 'les',
        'des', 'une', 'pas', 'qui', 'faut', 'peut',
      ]),
      en: this.countLanguageMatches(normalized, [
        'what', 'which', 'where', 'when', 'how', 'much', 'are', 'the',
        'price', 'prices', 'registration', 'fee',
      ]),
      es: this.countLanguageMatches(normalized, [
        'cual', 'cuales', 'donde', 'cuando', 'como', 'cuanto',
        'precio', 'precios', 'inscripción', 'cuesta', 'para',
      ]),
    };

    if (scores.en > scores.fr && scores.en >= scores.es) return 'en';
    if (scores.es > scores.fr && scores.es > scores.en) return 'es';
    return 'fr';
  }

  private countLanguageMatches(text: string, terms: string[]): number {
    return terms.reduce(
      (score, term) => score + (new RegExp(`\\b${term}\\b`, 'u').test(text) ? 1 : 0),
      0,
    );
  }
}