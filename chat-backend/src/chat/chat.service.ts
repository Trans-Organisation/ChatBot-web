import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { VectorService } from '../vector/vector.service.js';
import { DISCIPLINE_LABELS, normalizeDiscipline } from '../ingestion/discipline.util.js';
import { currentEdition, detectEdition, isOutdatedEdition } from '../ingestion/edition.util.js';
import { Mistral } from '@mistralai/mistralai';

interface ContextSource {
  label: string;
  event: string;
  content: string;
}

/**
 * Séparateur entre la réponse affichée et les preuves (citations + source).
 * Les preuves sont conservées en base pour répondre à « où vois-tu ça ? », mais jamais affichées.
 */
const EVIDENCE_MARKER = '\n\n[[PREUVES]]\n';

/** Interrompt le flux normal quand la réponse est déjà construite sans appel au modèle. */
class SkipGeneration extends Error {}

@Injectable()
export class ChatService {
  private mistral: Mistral;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(VectorService) private readonly vectorService: VectorService,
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
      const formattedHistory = dbMessages.slice(0, -1).slice(-6).map((msg) => ({
        role: msg.sender === 'utilisateur' ? ('user' as const) : ('assistant' as const),
        content: msg.content.split(EVIDENCE_MARKER)[0]!,
      }));

      // « Où vois-tu ça ? » : on ne relance pas de recherche, on montre le passage
      // sur lequel s'appuyait la réponse précédente (ou on dit honnêtement qu'il n'y en avait pas).
      if (this.isSourceQuestion(content)) {
        const previousAnswer =
          [...dbMessages.slice(0, -1)].reverse().find((msg) => msg.sender !== 'utilisateur')?.content ?? '';
        aiReply = this.explainPreviousSource(previousAnswer, content);
        throw new SkipGeneration();
      }

      // Réécrit la question en question autonome (résout « et le jeudi ? », « et pour les enfants ? »…)
      // pour que la recherche ne dépende plus d'une concaténation brute de l'historique.
      const ragQuery = await this.rewriteQuestion(content, formattedHistory, sectionLabel);

      const DISTANCE_THRESHOLD = Number(process.env.RAG_DISTANCE_THRESHOLD ?? 0.55);
      const language = this.detectLanguage(content);
      const languageName = language === 'en' ? 'English' : language === 'es' ? 'Spanish' : 'French';
      // « 8 ans » ne ressemble pas à « nés en 2016 et 2017 » pour la recherche : on ajoute
      // les années de naissance possibles pour retrouver les tableaux de catégories.
      const birthYears = this.birthYearsFromAge(`${content} ${ragQuery}`);
      const searchQuery = birthYears
        ? `${ragQuery} (enfant né en ${birthYears.join(' ou ')}, année de naissance, catégories d'âge, épreuve ouverte aux enfants nés entre)`
        : ragQuery;
      const relevantChunks = await this.vectorService.searchSimilarChunks(
        searchQuery,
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

      if (validChunks.length === 0) {
        aiReply = this.getFallbackResponse(content, 'not-found');
      } else {
        const sources: ContextSource[] = validChunks.map((chunk) => ({
          label: this.sourceLabel(chunk.metadata),
          event: this.eventLabel(chunk.discipline),
          content: chunk.content,
        }));
        const contextText = sources
          .map(
            (source, index) =>
              `[SOURCE ${index + 1} | Épreuve : ${source.event} | ${source.label}]\n${source.content}`,
          )
          .join('\n---\n');

      const disciplineInstruction =
        discipline === 'general'
          ? `L'utilisateur consulte actuellement le portail général de La Transju' (aucune épreuve spécifique sélectionnée).
Ne mélange jamais les règlements entre les différentes épreuves. Si la question ne précise pas l'épreuve, déduis-la du sens de la question quand c'est évident (ex. un enfant → courses jeunes) et réponds en nommant clairement l'épreuve concernée ; si plusieurs épreuves du contexte correspondent, réponds pour chacune séparément en les nommant (avec leur date). Ne demande de préciser l'épreuve que si le contexte ne permet vraiment pas de répondre.`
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
8. Chaque source indique son épreuve (« Épreuve : … »). Nomme toujours l'épreuve d'après cette étiquette, jamais d'après une autre source. Une information d'une épreuve ne s'applique jamais à une autre (ex. les courses jeunesse du Marathon Franco-Suisse ne sont pas La Transju' Jeunes).
8 bis. Reste concis et reprends les chiffres, dates et noms tels qu'ils sont écrits.
9. L'historique de conversation sert uniquement à comprendre la question. Ce n'est jamais une source : une information présente dans une réponse précédente mais absente du contexte officiel actuel ne doit pas être répétée.
10. FORMAT : va droit au contenu, sans formule d'appel ni de politesse, en phrases courtes (listes à puces autorisées si utile).

11. Quand l'utilisateur donne un âge, compare les années de naissance des « Calculs vérifiés » aux années de naissance écrites dans le contexte (ex. « nés entre 2009 et 2017 », « nés en 2016 et 2017 ») pour répondre.
12. Si la réponse dépend d'une information que tu n'as pas (ex. l'année de naissance exacte), présente chaque cas possible tel qu'écrit dans le contexte, ou demande la précision.

FORMAT DE SORTIE OBLIGATOIRE : un objet JSON, rien d'autre :
{"status": "answer" | "clarify" | "not_found", "answer": "<ta réponse ou ta question>", "citations": [{"source": <numéro n de l'étiquette [SOURCE n]>, "quote": "<passage recopié mot pour mot>"}]}
- "answer" : tu réponds avec des informations du contexte (citations obligatoires).
- "clarify" : il te manque une précision de l'utilisateur pour répondre (ex. quelle épreuve, quelle année de naissance) ; "answer" contient uniquement ta question de précision, "citations" peut être vide.
- "citations" : 1 à 3 passages COPIÉS EXACTEMENT, caractère pour caractère, depuis le contexte, qui prouvent chaque information de "answer". Ne reformule jamais une citation.
- Chaque chiffre, date, heure, distance ou prix de "answer" doit apparaître dans une des citations.
- "answer" ne mentionne jamais de source, de nom de document, de citation ni « SOURCE n » : réponds simplement à la question.
- Si l'information demandée est absente du contexte : {"status": "not_found", "answer": "", "citations": []}.`,
      };

      const response = await this.mistral.chat.complete({
        // Modèle de rédaction de la réponse (configurable). La reformulation reste sur mistral-small.
        model: process.env.MISTRAL_CHAT_MODEL ?? 'mistral-medium-latest',
        temperature: 0.0, // 👈 0.0 pour empêcher l'IA d'improviser ou de deviner
        randomSeed: 42, // même question + même contexte => même réponse
        responseFormat: { type: 'json_object' },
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
          aiReply = this.buildCheckedReply(
            messageContent,
            sources,
            `${content} ${ragQuery} ${ageHint} ${todayText}`,
            content,
          );
        }

      }
    }
  } catch (error) {
      if (!(error instanceof SkipGeneration)) {
        console.error('Erreur lors du traitement du message dans ChatService :', error);
      }
    }

    // La forme « mail » est réservée au renvoi vers l'adresse de contact.
    const finalReply = this.isNotFoundReply(aiReply)
      ? this.formatAsEmail(aiReply, content)
      : aiReply;

    await this.prisma.message.create({
      data: {
        content: finalReply,
        sender: 'ai',
        sessionId,
      },
    });

    return {
      reply: finalReply.split(EVIDENCE_MARKER)[0]!,
    };
  }

  /**
   * Pré-calcule l'année de naissance quand l'utilisateur donne un âge (« mon fils a 8 ans »).
   * Les LLM se trompent sur ce type d'arithmétique et ne connaissent pas la date du jour.
   */
  private extractAge(text: string): number | null {
    const match = text.match(/(?<!\d)(\d{1,2})\s*(ans|an|years?\s*old|años|año)\b/i);
    const age = match ? Number(match[1]) : NaN;
    return age >= 1 && age <= 99 ? age : null;
  }

  private currentYear(today = new Date()): number {
    return Number(today.toLocaleDateString('en-CA', { timeZone: 'Europe/Paris', year: 'numeric' }));
  }

  /** Années de naissance possibles pour l'âge cité dans la question (anniversaire passé ou non). */
  private birthYearsFromAge(text: string): [number, number] | null {
    const age = this.extractAge(text);
    if (age === null) return null;
    const year = this.currentYear();
    return [year - age, year - age - 1];
  }

  private buildAgeHint(text: string, today: Date): string {
    const age = this.extractAge(text);
    if (age === null) return '';
    const year = this.currentYear(today);
    const edition = currentEdition();
    const afterBirthday = year - age;
    const beforeBirthday = year - age - 1;
    return `\n\nCalculs vérifiés (à utiliser tels quels, ne pas recalculer) :
- Nous sommes en ${year}. Une personne de ${age} ans est née en ${afterBirthday} si son anniversaire de ${year} est déjà passé, sinon en ${beforeBirthday}.
- Âge atteint pendant l'année ${edition} : ${edition - afterBirthday} ans si née en ${afterBirthday}, ${edition - beforeBirthday} ans si née en ${beforeBirthday}.
- OBLIGATOIRE si l'année de naissance exacte n'est pas donnée : réponds séparément pour les DEUX cas, « s'il est né en ${afterBirthday} : … » puis « s'il est né en ${beforeBirthday} : … », chacun avec la catégorie / distance / horaire correspondant écrit dans le contexte. Ne conclus jamais sur un seul des deux cas.`;
  }

  /** Vrai si la réponse est le renvoi « je ne trouve pas, contactez contact@latransju.com ». */
  private isNotFoundReply(reply: string): boolean {
    return (
      reply.includes('contact@latransju.com') &&
      /(ne trouve pas|couldn't find|could not find|can't find|no encuentro)/i.test(reply)
    );
  }

  /**
   * Contrôle anti-invention fait par le code (pas par l'IA) :
   * 1. chaque citation doit exister mot pour mot dans la source annoncée ;
   * 2. chaque nombre de la réponse doit figurer dans un extrait cité (ou dans la question).
   * Si la réponse ne passe pas, on n'affiche que les passages validés du document, sinon le renvoi au contact.
   */
  private buildCheckedReply(
    rawJson: string,
    sources: ContextSource[],
    allowedNumbersText: string,
    question: string,
  ): string {
    const notFound = this.getFallbackResponse(question, 'not-found');
    let parsed: { status?: unknown; found?: unknown; answer?: unknown; citations?: unknown };
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      console.warn('[RAG Check] JSON invalide, renvoi au contact.');
      return notFound;
    }

    const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
    if (!answer) return notFound;

    // Question de précision : pas de citation nécessaire, mais aucun chiffre inventé.
    if (parsed.status === 'clarify') {
      const allowed = new Set(this.extractNumbers(allowedNumbersText));
      return this.extractNumbers(answer).every((n) => allowed.has(n)) ? answer : notFound;
    }
    if (parsed.status !== 'answer' && parsed.found !== true) return notFound;

    // La citation doit exister mot pour mot dans le contexte. On la cherche d'abord dans la source
    // annoncée, puis dans toutes les autres (le modèle se trompe parfois de numéro de source).
    const normalizedSources = sources.map((source) => this.normalizeForMatch(source.content));
    const citations = (Array.isArray(parsed.citations) ? parsed.citations : [])
      .map((c: any) => {
        const quote = String(c?.quote ?? '').trim();
        const announced = Number(c?.source) - 1;
        const index =
          quote.length < 8
            ? -1
            : normalizedSources[announced] !== undefined &&
                this.quoteMatches(quote, normalizedSources[announced]!)
              ? announced
              : normalizedSources.findIndex((text) => this.quoteMatches(quote, text));
        if (index < 0) console.warn('[RAG Check] Citation introuvable dans le contexte :', quote.slice(0, 120));
        return { index, quote };
      })
      .filter(({ index }) => index >= 0);

    if (citations.length === 0) {
      console.warn('[RAG Check] Aucune citation vérifiable, renvoi au contact.');
      return notFound;
    }

    // Un chiffre est accepté s'il figure dans un extrait que le modèle a effectivement cité
    // (ex. « 20 janvier » écrit dans le même extrait que la citation), ou dans la question.
    const citedSources = [...new Set(citations.map((c) => c.index))].map((i) => sources[i]!.content);
    const allowedNumbers = new Set(
      [...citations.map((c) => c.quote), ...citedSources, allowedNumbersText].flatMap((text) =>
        this.extractNumbers(text),
      ),
    );
    const unknownNumbers = this.extractNumbers(answer).filter((n) => !allowedNumbers.has(n));

    const quotesBlock = citations.map((c) => `> « ${c.quote.replace(/\s+/g, ' ')} »`).join('\n>\n');
    const sourceNames = [...new Set(citations.map((c) => sources[c.index]!.label))].join(', ');
    const footer = `${EVIDENCE_MARKER}${quotesBlock}\n\n*Source : ${sourceNames}*`;

    if (unknownNumbers.length > 0) {
      console.warn('[RAG Check] Nombres non justifiés par les citations :', unknownNumbers);
      const passages = citations.map((c) => `« ${c.quote.replace(/\s+/g, ' ')} »`).join('\n\n');
      return `Voici ce qu'indiquent les documents officiels à ce sujet :\n\n${passages}${footer}`;
    }

    return `${answer}${footer}`;
  }

  private eventLabel(discipline: string): string {
    const labels: Record<string, string> = {
      trail: "La Transju' Trails",
      cyclo: "La Transju' Cyclo",
      nordique: "La Transju' / Transjurassienne (ski de fond)",
      jeunes: "La Transju' Jeunes (ski de fond, enfants)",
      marathon: 'Marathon Franco-Suisse (course à pied, septembre)',
    };
    return labels[discipline] ?? "Toutes épreuves de La Transju'";
  }

  private sourceLabel(metadata: any): string {
    return (
      metadata?.fileName ??
      metadata?.title ??
      metadata?.url ??
      metadata?.filePath ??
      'document officiel'
    );
  }

  /**
   * Forme de comparaison : minuscules, sans accents, uniquement lettres et chiffres.
   * Insensible à la mise en page des PDF (« 2\nème », doubles espaces, puces, apostrophes).
   */
  private normalizeForMatch(text: string): string {
    return text
      .toLocaleLowerCase('fr-FR')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .replace(/[^\p{L}\p{N}]+/gu, '');
  }

  /**
   * Vrai si la citation est dans le texte normalisé. Si le modèle a recollé plusieurs morceaux
   * (titre + puce, phrases éloignées, lignes d'un tableau), chaque morceau d'au moins 12 caractères doit y être.
   */
  private quoteMatches(quote: string, normalizedSource: string): boolean {
    if (normalizedSource.includes(this.normalizeForMatch(quote))) return true;
    const segments = quote
      .split(/\s*(?:[●•▪]|\.{3}|…|\n|\s-\s)\s*|(?<=[.!?;:])\s+/)
      .map((segment) => this.normalizeForMatch(segment))
      .filter((segment) => segment.length >= 12);
    return segments.length >= 2 && segments.every((segment) => normalizedSource.includes(segment));
  }

  /** Nombres d'un texte, « 3,6 » et « 3.6 » considérés identiques ; « 14h00 » donne 14 et 00. */
  private extractNumbers(text: string): string[] {
    return (text.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));
  }

  private isSourceQuestion(question: string): boolean {
    return /(o[uù]\s+(est[- ]ce\s+que\s+)?(tu\s+)?(vois|voit|voix|as[- ]?tu\s+(vu|trouv|lu)|tu\s+as\s+(vu|trouv|lu)|trouves?\s+(tu|[cç]a)|lis|lit)|d'o[uù]\s+(vient|sort|tiens)|quelle\s+est\s+(ta|la|votre)\s+source|ta\s+source|tes\s+sources|prouve|where\s+did\s+you\s+(see|find|get)|what('s|\s+is)\s+your\s+source)/i.test(
      question,
    );
  }

  private explainPreviousSource(previousAnswer: string, question: string): string {
    const language = this.detectLanguage(question);
    const evidence = (previousAnswer.split(EVIDENCE_MARKER)[1] ?? '').trim();

    if (evidence) {
      return language === 'en'
        ? `My previous answer is based on this passage from the official documents:\n\n${evidence}`
        : language === 'es'
          ? `Mi respuesta anterior se basa en este pasaje de los documentos oficiales:\n\n${evidence}`
          : `Ma réponse précédente s'appuie sur ce passage des documents officiels :\n\n${evidence}`;
    }
    return language === 'en'
      ? 'My previous answer was not based on a verifiable passage of the official documents: please do not rely on it. For any question, please contact the organization at contact@latransju.com.'
      : language === 'es'
        ? 'Mi respuesta anterior no se basaba en un pasaje verificable de los documentos oficiales: no la tenga en cuenta. Para cualquier pregunta, contacte con la organización en contact@latransju.com.'
        : "Ma réponse précédente ne s'appuyait sur aucun passage vérifiable des documents officiels : merci de ne pas en tenir compte. Pour toute question, contactez l'organisation à : contact@latransju.com.";
  }

  /**
   * Habille le renvoi vers l'adresse de contact en e-mail : formule d'appel, corps,
   * formule de politesse, mention de réponse automatique.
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
        randomSeed: 42,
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