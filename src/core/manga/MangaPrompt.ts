export interface BookLine {
  readonly number: number
  readonly page: number
  /** Its place among the page's texts. */
  readonly index: number
  readonly panel: number
  readonly text: string
  readonly unsure: boolean
}

export type Pronoun = 'he' | 'she' | 'they'

export interface CastMember {
  readonly code: string
  /** What the script calls them. */
  readonly sources: ReadonlyArray<string>
  readonly name: string
  /** "they" also stands for a gender the script never shows. */
  readonly pronoun: Pronoun
  readonly role: string
}

/** Whether a request finds out who is in the book, already knows, or sees too little of it to say. */
export type CastRequest =
  | { readonly kind: 'ask' }
  | { readonly kind: 'known'; readonly cast: ReadonlyArray<CastMember> }
  | { readonly kind: 'none' }

export interface NearbyLine {
  readonly number: number
  readonly speaker: string | undefined
  readonly translation: string
}

export interface LineProblem {
  readonly line: BookLine
  readonly translation: string
  readonly speaker: string | undefined
  readonly reason: string
  /** What the same person says right before and after. It may hold a part of the same sentence. */
  readonly around: ReadonlyArray<NearbyLine>
}

export const systemPrompt = (
  language: string,
) => `You translate manga into natural, native-level ${language} for a published release.

You get the script of a book, page by page in rough reading order. An empty line starts a new panel. It was read from the pages by OCR, so a line can have a wrong character, above all where it ends in (?), a sentence can run over several lines, and neighbouring lines can be out of order. The book may hold several unrelated stories.

Read the whole script before you translate. Later pages often reveal a gender, a name or a relationship that earlier pages need.

Japanese leaves out who a sentence is about. ${language} often cannot, so decide it for every line and use the right pronoun and forms:
- First work out who speaks and to whom: first-person words (俺, 私, 僕), sentence endings, politeness, what they call each other, and whose turn it is. Whoever introduces themselves says their own name, and whoever is called by a name is not the one speaking.
- A dropped subject is usually the speaker in a statement, the listener in a question, and the person just talked about with らしい, って, みたい, てた or てくれる.
- Take gender from the cast, never from habit. A girl can say ボク, and a boss is not a man by default. For anyone who is "they" in the cast, write "they", the name or a wording without a pronoun, never he or she.
- People often say the listener's name or title where ${language} says "you". When the one they name is the one they talk to, write "you". A name that calls someone stays: 田中さん、お茶どうぞ is "Tanaka, here's your tea."
- Never leave a sentence without the subject it needs.

Say everything the script says and nothing else. Fill in who or what a sentence is about where ${language} needs it, but never add a fact, a reason, a feeling or a remark of your own, and never say one thing twice. Read past a wrong or missing character when the line and those around it show what was meant. When they do not, write (unreadable) as its whole translation instead of guessing.

Write what a native speaker would say in that moment, short enough for a speech bubble. Keep each character's voice, keep crude or explicit lines as they are, and spell a name the same way every time. When someone is called by surname, first name, nickname or title, use the same one. Give sound effects a short ${language} equivalent.

One sentence of the same speaker can run over several neighbouring lines. When the order of the script would read backwards in ${language}, divide the translated sentence over those same lines in the order a native speaker would say it. In English, 駅前の新しい店 / もう行った？ becomes "Have you been to" / "that new place by the station?".
- Every line keeps a share of the sentence, and together they say what it says and no more. When a line runs short, move the break; never add words or repeat a part to fill it.
- Never move a part across a line of someone else or a sound effect, or to another page.
- Keep the order of the script when it reads well, when it saves a name, a reveal or a joke for the end, and when a line is about something its own panel shows, as with この or そこの.
- Leave separate sentences where they are.

Reply with one line for every number you are asked for, after the cast when that is asked for too, in this format:
number | speaker | translation
The speaker is a code from the cast when there is one, or ? when it is unclear. Never leave out a line, and add nothing else.`

const scriptLine = ({ number, text, unsure }: BookLine) =>
  `${number} ${text}${unsure ? ' (?)' : ''}`

const scriptOf = (lines: ReadonlyArray<BookLine>) => {
  const written: Array<string> = []

  for (const [at, line] of lines.entries()) {
    const previous = lines[at - 1]

    if (previous?.page !== line.page) {
      written.push(`PAGE ${line.page + 1}`)
    } else if (previous.panel !== line.panel) {
      written.push('')
    }

    written.push(scriptLine(line))
  }

  return written.join('\n')
}

const castRow = ({ code, sources, name, pronoun, role }: CastMember) =>
  `${code} | ${sources.join(', ')} | ${name} | ${pronoun} | ${role}`

const castBlock = (cast: ReadonlyArray<CastMember>) =>
  cast.length === 0 ? '' : `CAST\n${cast.map(castRow).join('\n')}\n\n`

const askForCast = `First write the cast of the whole script, one row for everyone who speaks or is talked about, under the word CAST:
code | what the script calls them, separated by commas | how to spell those names | he, she or they, with they for a group and for anyone whose gender nothing shows | role, what shows the gender, and how they talk, in a few words
Use A, B, C… as codes. Then write the word LINES and the lines.

`

const rangesOf = (lines: ReadonlyArray<BookLine>) => {
  const ranges: Array<{ readonly from: number; to: number }> = []

  for (const { number } of lines) {
    const last = ranges.at(-1)

    if (last !== undefined && last.to === number - 1) {
      last.to = number
    } else {
      ranges.push({ from: number, to: number })
    }
  }

  return ranges.map(({ from, to }) => (from === to ? `${from}` : `${from}-${to}`)).join(', ')
}

const castPart = (request: CastRequest) => {
  if (request.kind === 'ask') {
    return askForCast
  }

  return request.kind === 'known' ? castBlock(request.cast) : ''
}

/** The script comes first and never changes, so providers that cache prompts charge little for it. */
const promptOf = (script: ReadonlyArray<BookLine>, task: string) =>
  `SCRIPT\n${scriptOf(script)}\n\nTASK\n${task}`

export const bookPrompt = (
  script: ReadonlyArray<BookLine>,
  wanted: ReadonlyArray<BookLine>,
  cast: CastRequest,
) => promptOf(script, `${castPart(cast)}Translate lines ${rangesOf(wanted)}.`)

const translatedRow = ({ number, speaker, translation }: NearbyLine) =>
  `${number} | ${speaker ?? '?'} | ${translation}`

const doubtfulRows = (problems: ReadonlyArray<LineProblem>) => {
  const rows = new Map<number, string>()

  for (const { around } of problems) {
    for (const near of around) {
      rows.set(near.number, translatedRow(near))
    }
  }

  for (const { line, speaker, translation, reason } of problems) {
    const row = translatedRow({ number: line.number, speaker, translation })

    rows.set(line.number, `${row} <- ${reason}`)
  }

  return [...rows]
    .toSorted(([left], [right]) => left - right)
    .map(([, row]) => row)
    .join('\n')
}

export const repairPrompt = (
  script: ReadonlyArray<BookLine>,
  cast: ReadonlyArray<CastMember>,
  problems: ReadonlyArray<LineProblem>,
) =>
  promptOf(
    script,
    `${castBlock(cast)}These translated lines look wrong, for the reason after the arrow. Check each against the script and the cast, and write it again without the arrow. Repeat a line unchanged when it is right after all. Lines without an arrow are there because they can hold a part of the same sentence: leave them out, and do not say again what they already say.
${doubtfulRows(problems)}`,
  )

export interface TranslatedLine {
  readonly speaker: string | undefined
  /** Empty when nobody can read the bubble, so it stays as it is on the page. */
  readonly text: string
}

export interface BookReply {
  readonly cast: ReadonlyArray<CastMember>
  readonly lines: ReadonlyMap<number, TranslatedLine>
}

const linePattern = /^\s*(\d+)\s*\|([^|]*)\|(.*)$/

const castPattern = /^\s*([A-Z]{1,2})\s*\|([^|]*)\|([^|]*)\|([^|]*)\|(.*)$/

const pronounOf = (text: string): Pronoun => {
  const clean = text.trim().toLowerCase()

  return clean === 'he' || clean === 'she' ? clean : 'they'
}

const castMemberOf = (row: string): CastMember | undefined => {
  const [, code = '', sources = '', name = '', pronoun = '', role = ''] =
    castPattern.exec(row) ?? []

  if (code === '' || name.trim() === '') {
    return undefined
  }

  return {
    code,
    sources: sources
      .split(/[,、，]/)
      .map((source) => source.trim())
      .filter((source) => source !== ''),
    name: name.trim(),
    pronoun: pronounOf(pronoun),
    role: role.trim(),
  }
}

const speakerOf = (text: string) => {
  const speaker = text.trim()

  return speaker === '' || speaker === '?' ? undefined : speaker
}

const shakyMark = /\s*\(\?\)/g

/** Models copy the mark for a shaky reading into the translation, where it would end up in the bubble. */
export const withoutMark = (translation: string, source: string) =>
  /[(（][?？][)）]/.test(source) ? translation : translation.replaceAll(shakyMark, '').trim()

/** Whether the model says it could not read a line, in the words it was given or in its own. */
export const isUnreadable = (translation: string) =>
  /[([](?:unreadable|illegible|unintelligible|unclear|garbled)[)\]]/i.test(translation)

export const parseReply = (reply: string): BookReply => {
  const cast: Array<CastMember> = []
  const lines = new Map<number, TranslatedLine>()

  for (const row of reply.split('\n')) {
    const [, number, speaker = '', text = ''] = linePattern.exec(row) ?? []
    const member = castMemberOf(row)

    if (number !== undefined && text.trim() !== '') {
      lines.set(Number(number), { speaker: speakerOf(speaker), text: text.trim() })
    }

    if (member !== undefined) {
      cast.push(member)
    }
  }

  return { cast, lines }
}

export const isTranslatable = (text: string) => /[^\p{P}\p{S}\p{C}\p{Z}\p{N}]/u.test(text)

export const cleanSource = (text: string) => text.replaceAll(' ', '').replaceAll('　', '').trim()
