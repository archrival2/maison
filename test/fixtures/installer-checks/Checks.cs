using System;
using System.Linq;

static class Checks
{
    /// <summary>`node FILE...`: whether only administrators can change each; `task NAME...`: whether one made it.</summary>
    static void Main(string[] a)
    {
        foreach (var x in a.Skip(1)) Console.WriteLine(a[0] == "node" ? Maison.Prereqs.AdministratorsOnly(x) : Maison.Tasks.ByAdministrator(x));
    }
}
