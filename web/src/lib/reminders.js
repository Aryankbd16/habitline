import { addDays, dayOfWeek, parseDateStr, todayStr } from './dateUtils.js'
import { isHabitScheduledOn, targetProgress } from './schedule.js'

const slotPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const twoHours = 2 * 60 * 60 * 1000
export const preferenceKey = (account) => 'habitline:browser-reminders:' + account

export function reminderPermission(environment = globalThis) {
  if (!environment.isSecureContext || !environment.Notification || !environment.navigator?.serviceWorker) return 'unsupported'
  return environment.Notification.permission
}

export function reminderTag(account, habitId, date, slot) {
  return JSON.stringify([account, habitId, date, slot])
}

export function reminderDue(date, slot) {
  const local = parseDateStr(date)
  const [hour, minute] = slot.split(':').map(Number)
  // Date uses the earlier occurrence in a fall overlap and moves spring-gap
  // times forward by the gap, matching LocalDateTime.atZone on Android.
  local.setHours(hour, minute, 0, 0)
  return local.getTime()
}

export function planReminders({ habits, completions, pending = [] }, now = new Date()) {
  const date = todayStr(now)
  const marks = new Map()
  for (const row of completions) {
    if (!marks.has(row.habitId)) marks.set(row.habitId, new Set())
    marks.get(row.habitId).add(row.date)
  }
  const queued = new Set(pending.filter((row) => row.completed && !row.error && row.date === date).map((row) => row.habitId))
  const upcoming = []
  const valid = []
  const due = []
  for (const habit of habits) {
    const slots = habit.reminderTime?.split(',').filter((slot) => slotPattern.test(slot)) ?? []
    const dates = marks.get(habit.id) ?? new Set()
    if (habit.isArchived || !slots.length || dates.has(date) || queued.has(habit.id) ||
        !isHabitScheduledOn(habit, date) || ((habit.reminderDays ?? 127) & (1 << dayOfWeek(date))) === 0) continue
    const progress = targetProgress(habit, dates, date)
    if (progress?.achieved) continue
    const tickets = slots.map((slot) => ({
      habit, date, slot, at: reminderDue(date, slot), progress,
      tag: reminderTag(habit.userId, habit.id, date, slot),
    }))
    valid.push(...tickets.map(({ tag }) => tag))
    upcoming.push(...tickets.filter((ticket) => ticket.at > now))
    const latest = tickets.filter((ticket) => ticket.at <= now)
      .sort((a, b) => b.at - a.at || b.slot.localeCompare(a.slot))[0]
    if (latest && (!progress || now - latest.at <= twoHours)) due.push(latest)
  }
  const midnight = parseDateStr(addDays(date, 1)).getTime()
  return { due, valid, next: upcoming.reduce((earliest, ticket) => Math.min(earliest, ticket.at), midnight) }
}

const topics = [
  ['interview|interviews|interviewing|job interview|job application|resume|cover letter', 'Practise an interview question or review an example from your experience', 'Pick one part of your interview preparation'],
  ['java|javascript|kotlin|python|programming|coding|dsa|software development|debugging|technical documentation|code review|technical skills', 'Work through a technical example', 'Pick one technical concept to practise'],
  ['startup|start up|startups|business idea|business plan|entrepreneurship|side business|launch a product', 'Choose one step for your business idea', 'Work on one part of your plan'],
  ['japanese|spanish|french|german|mandarin|korean|italian|arabic|language learning|vocabulary|hiragana|kanji|duolingo', 'Practise a few words or say a short phrase aloud', 'Try a short language session'],
  ['public speaking|speech practice|toastmasters|presentation rehearsal', 'Rehearse one point aloud', 'Try one part of your talk'],
  ['skincare|skin care|skin routine|wash my face', 'Set aside a moment for your skincare routine', 'Make time for the skincare steps you chose'],
  ['photography|photographs|take photos|photo editing|camera practice', 'Try one composition with your camera', 'Review a photo and choose something to try next time'],
  ['guitar|piano|violin|drums|singing|songwriting|music|ukulele|flute', 'Pick a piece or skill to practise', 'Try a focused music practice session'],
  ['creative|art|drawing|painting|sketching|watercolour|watercolor|illustration|sculpting|writing', 'Set aside a little time to create', 'Pick one technique to practise'],
  ['workout|strength training|exercise|running|push ups|pushups|gym|cycling|fitness|swimming|work out|sports|training', 'Make time for a training session', 'Choose one part of your planned workout'],
  ['study|studying|revision|homework|exam|coursework|reading|read a book|clinical preparation|academic', 'Set aside a focused study or reading session', 'Choose one topic or passage to work through'],
  ['organize|organise|declutter|tidy|housework|laundry', 'Pick one small area to tidy', 'Choose one household task you can finish'],
  ['meditate|meditation|mindfulness|journal|journaling|gratitude', 'Set aside a quiet moment for your practice', 'Take a little time to reflect'],
].map(([terms, ...prompts]) => ({ terms: terms.split('|'), prompts }))

const neutral = ['Take one small step on your habit', 'Make time for the routine you chose']
const broadTerms = new Set(['study', 'studying', 'revision', 'reading', 'training', 'creative'])
const words = (value = '') => value.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

function topicScores(value, includeBroad = true) {
  const text = ' ' + words(value) + ' '
  return topics.map((topic) => topic.terms.reduce((score, term) => {
    if (!text.includes(' ' + term + ' ')) return score
    if (broadTerms.has(term)) return score + (includeBroad ? 1 : 0)
    return score + 2 * term.split(' ').length
  }, 0))
}

function promptsFor(habit) {
  const title = topicScores(habit.name, false)
  const details = topicScores(habit.description)
  if ((title[0] || details[0]) && (title[1] || details[1])) {
    return ['Try one programming interview question', 'Review a technical interview example and explain your solution']
  }
  const winningScore = Math.max(...title)
  const nameScores = topicScores(habit.name)
  const scores = winningScore ? title.map((score, i) => score === winningScore ? score + details[i] : 0) :
    Math.max(...details) ? details : topicScores(habit.category).map((score, i) => score * 100 + nameScores[i])
  const best = Math.max(...scores)
  const winners = topics.filter((_, i) => scores[i] === best)
  if (best > 0) return winners.length === 1 ? winners[0].prompts : neutral
  if (/^(learn|research|study)\b/.test(words(habit.name))) return ['Review one idea', 'Work through one example']
  if (/^(practice|practise|rehearse)\b/.test(words(habit.name))) return ['Pick one skill to practise', 'Start with a small exercise you can repeat']
  if (/^(build|develop|create)\b/.test(words(habit.name))) return ['Choose one part of your project', 'Pick one next step for your project']
  return neutral
}

export function reminderBody(habit, progress, slot, date) {
  if (progress?.achieved) return null
  const prompts = promptsFor(habit)
  const [hour, minute] = slot.split(':').map(Number)
  const selected = prompts[(Number(date.slice(-2)) + hour + minute) % prompts.length]
  const timing = hour >= 5 && hour < 12 ? 'This morning' : hour >= 12 && hour < 17 ? 'This afternoon' :
    hour >= 17 && hour < 23 ? 'This evening' : 'When you have a moment'
  const prompt = timing + ', ' + selected[0].toLowerCase() + selected.slice(1) + '.'
  if (!progress) return prompt
  const { completed, target, period, remaining, daysRemaining } = progress
  const ending = daysRemaining === 1 ? 'today' : daysRemaining === 2 ? 'tomorrow' : 'in ' + (daysRemaining - 1) + ' days'
  const status = completed + ' of ' + target + ' this ' + period + '. ' + remaining + ' remaining.'
  return [status, daysRemaining <= 3 ? 'This period ends ' + ending + '.' : '', prompt].filter(Boolean).join(' ')
}

export function reminderLink({ account, habitId }, actionToken) {
  return actionToken
    ? '/?reminder=' + encodeURIComponent(actionToken)
    : '/analytics?habit=' + encodeURIComponent(habitId) + '&reminderAccount=' + encodeURIComponent(account)
}
