package com.habitline.data

import java.text.Normalizer
import java.time.LocalTime
import java.util.Locale

internal const val REMINDER_LAST_MESSAGE = "reminder-last-message"
private val diacritics = Regex("\\p{M}+")
private val wordSeparators = Regex("[^\\p{L}\\p{N}]+")

private data class ReminderTopic(
    val terms: String,
    val first: String,
    val second: String
) {
    val phrases = terms.split('|').filter(String::isNotEmpty).map { " ${it.words()} " }.distinct()
}

private fun String.words() = Normalizer.normalize(lowercase(Locale.ROOT), Normalizer.Form.NFD)
    .replace(diacritics, "").replace(wordSeparators, " ").trim()

private val neutral = ReminderTopic("", "Take one small step on your habit", "Make some time for the routine you chose")
private val market = ReminderTopic("cryptocurrency|crypto trading|bitcoin|stock trading|trading markets|investing|market analysis",
    "Spend some time learning how the market works", "Review one market concept in your learning material")
private val coding = ReminderTopic("java|javascript|kotlin|python|programming|coding|dsa|software development|debugging|technical documentation|code review",
    "Try solving one problem or working through an example", "Pick one technical concept to practise")
private val interview = ReminderTopic("interview|interviews|interviewing|job interview|job application|resume|résumé|cover letter",
    "Practise answering one interview question or review an example from your experience", "Pick one part of your job preparation to work on")
private val business = ReminderTopic("startup|start up|startups|business idea|business plan|entrepreneurship|side business|launch a product",
    "Choose one small step for your business idea", "Spend some time developing one part of your plan")
private val languages = ReminderTopic("japanese|spanish|french|german|mandarin|korean|italian|arabic|language learning|vocabulary|hiragana|kanji|duolingo",
    "Practise a few words or say a short phrase aloud", "Try a short language session with something you can repeat")
private val speaking = ReminderTopic("public speaking|give a talk|speech practice|toastmasters|presentation rehearsal|rehearse my speech",
    "Rehearse one part of your talk aloud", "Practise making one point clearly")
private val skin = ReminderTopic("skincare|skin care|skin routine|wash my face",
    "Set aside a moment for your skincare routine", "Make time for the skincare steps you chose")
private val photo = ReminderTopic("photography|photographs|take photos|photo editing|camera practice",
    "Try one composition with your camera", "Review a photo and choose one thing to try next time")
private val music = ReminderTopic("guitar|piano|violin|drums|singing|songwriting|music|ukulele|flute",
    "Pick a piece or skill to practice", "Try a focused music practice session")
private val art = ReminderTopic("drawing|painting|sketching|watercolour|watercolor|illustration|sculpting",
    "Set aside a little time to create", "Pick one technique to practice today")
private val fitness = ReminderTopic("workout|strength training|exercise|running|push ups|pushups|gym|cycling|fitness|swimming|work out",
    "Make time for your next training session", "Choose one part of your planned workout")
private val study = ReminderTopic("study|studying|revision|homework|exam|coursework|reading|read a book",
    "Make time for a focused study or reading session", "Choose one topic or passage to work through")
private val discipline = ReminderTopic("self discipline|personal discipline|build discipline",
    "Take one small step on your commitment", "Make room for the routine you want to build")
private val activities = ReminderTopic("extracurricular|co curricular|after school club",
    "Make time for your activity", "Pick one skill to work on at your next session")
private val home = ReminderTopic("organize|organise|declutter|tidy|clean my room|housework|laundry",
    "Pick one small area to tidy or organise", "Choose one household task you can finish")
private val wellBeing = ReminderTopic("meditate|meditation|mindfulness|journal|journaling|gratitude",
    "Set aside a quiet moment for your practice", "Take a little time to pause and reflect")
private val learning = ReminderTopic("", "Work through one example or review one idea", "Pick one thing you want to understand better")
private val practice = ReminderTopic("", "Pick one skill to practise for a few minutes", "Start with a small exercise you can repeat")
private val project = ReminderTopic("", "Choose one part of your project to work on", "Pick one next step you can make progress on")
private val routine = ReminderTopic("", "Make a little time for the routine you chose", "Start with one step in your routine")

private val topics = listOf(market, coding, interview, business, languages, speaking, skin, photo,
    music, art, fitness, study, discipline, activities, home, wellBeing)
private val categories = mapOf(
    coding to "coding|dsa|programming|technical skills", fitness to "fitness|sports|training",
    music to "music", art to "art|drawing", study to "study|academic|revision|clinical preparation|reading",
    discipline to "self discipline", activities to "co curricular|extracurricular"
).flatMap { (topic, names) -> names.split('|').map { it to topic } }.toMap()
private val broadTerms = setOf("study", "studying", "reading", "revision")

private fun topicMatches(text: String, includeBroadTerms: Boolean = true): List<ReminderTopic> {
    val normalized = " ${text.words()} "
    // Specific phrases such as "public speaking" deserve more weight than broad words.
    // Counting each phrase once prevents repeated text from overpowering other signals.
    val scores = topics.map { topic -> topic to topic.phrases.filter { it in normalized }.sumOf { phrase ->
        val term = phrase.trim()
        if (term in broadTerms) {
            if (includeBroadTerms) 1 else 0
        } else 2 + 2 * term.count { it == ' ' }
    } }
    val highest = scores.maxOf { it.second }
    return scores.filter { highest > 0 && it.second == highest }.map { it.first }
}

private fun reminderTopic(name: String, description: String, category: String): ReminderTopic {
    val title = topicMatches(name, includeBroadTerms = false)
    val details = topicMatches(description)
    if (title.size == 1) return title.single()
    if (title.isNotEmpty()) return title.intersect(details.toSet()).singleOrNull() ?: neutral
    if (details.isNotEmpty()) return details.singleOrNull() ?: neutral
    val prefix = name.words().split(' ').first()
    val intent = when (prefix) {
        "learn", "study", "research" -> learning
        "practice", "practise", "rehearse" -> practice
        "build", "develop", "create" -> project
        "maintain" -> routine
        else -> null
    }
    return categories[category.words()] ?: topicMatches(name).singleOrNull() ?: intent ?: neutral
}

internal fun reminderMessage(
    name: String,
    description: String,
    category: String,
    time: LocalTime,
    progress: FrequencyProgress?,
    variant: Int,
    previouslyReminded: Boolean = false,
    lastPosted: String? = null
): String? {
    if (progress?.achieved == true) return null
    val topic = reminderTopic(name, description, category)
    val timing = when (time.hour) {
        in 5..11 -> "This morning"
        in 12..16 -> "This afternoon"
        in 17..22 -> "This evening"
        else -> "When you have a moment"
    }
    val progressLine = progress?.let {
        val period = if (it.target.period == FrequencyPeriod.WEEK) "week" else "month"
        val remaining = "${it.remaining} remaining"
        val deadline = when (it.daysRemaining) {
            1 -> "today"
            2 -> "tomorrow"
            else -> "in ${it.daysRemaining - 1} days"
        }
        when {
            it.daysRemaining <= 3 && it.remaining >= it.daysRemaining ->
                "Your goal period ends $deadline, with $remaining."
            it.completed == 0 -> "0 of ${it.target.count} this $period. Ready to start?"
            it.remaining == 1 && previouslyReminded -> "One more session will meet your goal this $period."
            it.remaining == 1 -> "${it.completed} of ${it.target.count} this $period. One session left."
            else -> "${it.completed} of ${it.target.count} this $period. $remaining."
        }
    }
    val actions = listOf(topic.first, topic.second)
    val preferred = Math.floorMod(variant, actions.size)
    fun compose(action: String): String {
        val prompt = "$timing, ${action.replaceFirstChar { it.lowercase() }}."
        return if (progressLine == null) prompt else "$progressLine $prompt"
    }
    val first = compose(actions[preferred])
    return if (first == lastPosted) compose(actions[1 - preferred]) else first
}
