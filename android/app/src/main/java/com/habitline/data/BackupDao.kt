package com.habitline.data

import androidx.room.Dao
import androidx.room.Query

@Dao
interface BackupDao {
    @Query("SELECT * FROM habits WHERE profileId=:owner ORDER BY id")
    fun habits(owner: String): List<LocalHabit>

    @Query("SELECT r.* FROM schedule_revisions r JOIN habits h ON h.id=r.habitId WHERE h.profileId=:owner ORDER BY r.effectiveFrom,r.id")
    fun revisions(owner: String): List<ScheduleRevision>

    @Query("SELECT c.* FROM completions c JOIN habits h ON h.id=c.habitId WHERE h.profileId=:owner ORDER BY c.id")
    fun completions(owner: String): List<HabitCompletion>

    @Query("SELECT l.* FROM habit_relationships l JOIN habits h ON h.id=l.habitId WHERE h.profileId=:owner ORDER BY l.id")
    fun links(owner: String): List<HabitLink>

    @Query("SELECT * FROM tombstones WHERE profileId=:owner ORDER BY entity,entityId")
    fun deletions(owner: String): List<Deletion>

    @Query("SELECT * FROM preferences WHERE profileId=:owner AND `key` LIKE 'backup/%'")
    fun metadata(owner: String): List<ProfilePreference>

    @Query("""
        SELECT substr(`key`, length('backup/imported-completion/') + 1) FROM preferences
        WHERE profileId=:owner AND `key` GLOB 'backup/imported-completion/*'
        UNION
        SELECT substr(`key`, length('backup/origin/completion/') + 1) FROM preferences
        WHERE profileId=:owner AND `key` GLOB 'backup/origin/completion/*'
        UNION
        SELECT e.completionId FROM xp_events e JOIN preferences p ON p.profileId=e.profileId
          AND p.`key`='backup/origin/xp/' || e.completionId || '/' || e.kind
        WHERE e.profileId=:owner
    """)
    fun importedCompletionIds(owner: String): List<String>

    @Query("""
        SELECT id FROM habits h WHERE h.profileId=:owner AND (
          EXISTS(SELECT 1 FROM widget_bindings b WHERE b.habitId=h.id) OR
          EXISTS(SELECT 1 FROM goal_habits l JOIN goals g ON g.id=l.goalId WHERE l.habitId=h.id AND g.profileId<>:owner) OR
          EXISTS(SELECT 1 FROM challenge_habits l JOIN challenges c ON c.id=l.challengeId WHERE l.habitId=h.id AND c.profileId<>:owner) OR
          EXISTS(SELECT 1 FROM habit_relationships l JOIN habits a ON a.id=l.habitId WHERE l.relatedHabitId=h.id AND a.profileId<>:owner)
        ) ORDER BY id
    """)
    fun protectedHabits(owner: String): List<String>

    @Query("SELECT h.profileId FROM completions c JOIN habits h ON h.id=c.habitId WHERE c.id=:id")
    fun completionOwner(id: String): String?

    @Query("SELECT h.profileId FROM habit_relationships l JOIN habits h ON h.id=l.habitId WHERE l.id=:id")
    fun linkOwner(id: String): String?

    @Query("SELECT profileId FROM goals WHERE id=:id")
    fun goalOwner(id: String): String?

    @Query("SELECT profileId FROM challenges WHERE id=:id")
    fun challengeOwner(id: String): String?

    @Query("SELECT h.profileId FROM schedule_revisions r JOIN habits h ON h.id=r.habitId WHERE r.id=:id")
    fun revisionOwner(id: String): String?

    @Query("SELECT profileId FROM xp_events WHERE completionId=:id LIMIT 1")
    fun xpOwner(id: String): String?

    @Query("DELETE FROM completions WHERE habitId IN (SELECT id FROM habits WHERE profileId=:owner)")
    fun clearCompletions(owner: String)

    @Query("DELETE FROM habit_relationships WHERE habitId IN (SELECT id FROM habits WHERE profileId=:owner)")
    fun clearLinks(owner: String)

    @Query("DELETE FROM goals WHERE profileId=:owner")
    fun clearGoals(owner: String)

    @Query("DELETE FROM challenges WHERE profileId=:owner")
    fun clearChallenges(owner: String)

    @Query("DELETE FROM xp_events WHERE profileId=:owner")
    fun clearXp(owner: String)

    @Query("DELETE FROM schedule_revisions WHERE habitId IN (SELECT id FROM habits WHERE profileId=:owner)")
    fun clearRevisions(owner: String)

    @Query("DELETE FROM preferences WHERE profileId=:owner AND (`key` GLOB 'backup/provenance/*' OR `key` GLOB 'backup/imported-completion/*')")
    fun clearProvenance(owner: String)
}
